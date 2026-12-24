"""roo-extensions#5531: `fallback_model` on a hub no-failover refusal.

A thinking-off model pins the nominal on its pooled client
(`x-claudish-no-failover: 1`, claudish#1839). The hub either serves the
request or refuses it with HTTP 429 carrying `[No-failover refusal]`. This
suite holds the entry-level fallback: a model entry may name a
`fallback_model`; the refusal is then replayed ONCE on that entry, the result
says so (`fallback_from`, `fallback_reason`, `model_used`), and nothing else
triggers it (no `fallback_model`, an ordinary 429, or a pin an operator
header turned off).

Everything runs against a local HTTP endpoint — no real model call.
"""

import asyncio
import json
import os
import sys
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from sk_agent_config import AgentConfig, ModelConfig, SKAgentConfig

REFUSAL_BODY = {
    "error": {
        "message": (
            "[No-failover refusal] thinking-off request refused: z.ai plan "
            "simultaneous-request limit (code 1302)"
        ),
        "type": "rate_limit_error",
        "code": "rate_limit_exceeded",
    }
}
ORDINARY_429_BODY = {
    "error": {
        "message": "Rate limit reached for requests",
        "type": "rate_limit_error",
        "code": "rate_limit_exceeded",
    }
}


# A "slow" route answers after this long: beyond a 1 s ceiling, inside a 10 s one.
SLOW_S = 2.0


class _HubHandler(BaseHTTPRequestHandler):
    """Fake hub: route = first path segment; behaviour per route in `modes`."""

    requests: list = []
    modes: dict = {}

    def do_POST(self):  # noqa: N802 (http.server API)
        length = int(self.headers.get("Content-Length", "0"))
        raw = self.rfile.read(length)
        try:
            body = json.loads(raw.decode("utf-8"))
        except Exception:
            body = {}
        type(self).requests.append({
            "route": self.path.strip("/").split("/")[0],
            "path": self.path,
            "headers": {k.lower(): v for k, v in self.headers.items()},
            "body": body,
        })
        route = self.path.strip("/").split("/")[0]
        mode = type(self).modes.get(route, "ok")
        if mode == "refusal":
            self._json(429, REFUSAL_BODY)
        elif mode == "ordinary429":
            self._json(429, ORDINARY_429_BODY)
        else:
            if mode == "slow":
                time.sleep(SLOW_S)
            self._json(200, {
                "id": "c1", "object": "chat.completion", "created": 0,
                "model": "x",
                "choices": [{"index": 0, "finish_reason": "stop",
                             "message": {"role": "assistant",
                                         "content": f"served by {route}"}}],
                "usage": {"prompt_tokens": 1, "completion_tokens": 1,
                          "total_tokens": 2},
            })

    def _json(self, status, payload):
        data = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        try:
            self.wfile.write(data)
        except ConnectionError:
            pass  # the client gave up on a "slow" answer

    def log_message(self, *args):
        pass


class TestFallbackModelConfig(unittest.TestCase):
    def test_fallback_model_round_trip(self):
        m = ModelConfig.from_dict({"id": "m", "fallback_model": "local"})
        self.assertEqual(m.fallback_model, "local")
        self.assertEqual(m.to_dict()["fallback_model"], "local")
        again = ModelConfig.from_dict(m.to_dict())
        self.assertEqual(again.fallback_model, "local")

    def test_absent_keeps_legacy_shape(self):
        m = ModelConfig.from_dict({"id": "m"})
        self.assertEqual(m.fallback_model, "")
        self.assertNotIn("fallback_model", m.to_dict())


class _EndpointCase(unittest.TestCase):
    """One fake hub per test; every request recorded with its wire headers."""

    def setUp(self):
        _HubHandler.requests = []
        _HubHandler.modes = {}
        self.server = HTTPServer(("127.0.0.1", 0), _HubHandler)
        self.thread = threading.Thread(target=self.server.serve_forever,
                                       daemon=True)
        self.thread.start()
        self.origin = f"http://127.0.0.1:{self.server.server_address[1]}"

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()

    def _model(self, model_id: str, route: str, **extra):
        data = {
            "id": model_id,
            "base_url": f"{self.origin}/{route}/v1",
            "model_id": f"{model_id}-model",
            "api_key": "dummy-key-fake",
            # No SDK retry: one call_agent attempt = one wire request.
            "max_retries": 0,
            "thinking": False,
        }
        data.update(extra)
        return ModelConfig.from_dict(data)

    def _manager(self, models, agent_model="primary"):
        from sk_agent import SKAgentManager
        cfg = SKAgentConfig(
            models=models,
            agents=[
                AgentConfig(id="agent-a", model=agent_model,
                            system_prompt="x"),
            ],
            default_agent="agent-a",
        )
        manager = SKAgentManager(cfg)
        asyncio.run(manager._init_model_pool())
        return manager

    def _call(self, manager, conv_id="conv-fallback"):
        return asyncio.run(manager.call_agent(
            prompt="answer plainly",
            agent_id="agent-a",
            conversation_id=conv_id,
        ))

    def _requests_on(self, route):
        return [r for r in _HubHandler.requests if r["route"] == route]


class TestNoFailoverRefusalFallback(_EndpointCase):
    def test_refusal_runs_once_on_the_fallback_model(self):
        _HubHandler.modes = {"primary": "refusal", "fallback": "ok"}
        manager = self._manager([
            self._model("primary", "primary", fallback_model="fallback"),
            self._model("fallback", "fallback"),
        ])

        result = self._call(manager)

        self.assertIn("response", result, f"call must succeed: {result!r}")
        self.assertEqual(result["response"], "served by fallback")
        self.assertEqual(result["model_used"], "fallback")
        self.assertEqual(result["fallback_from"], "primary")
        self.assertIn("No-failover refusal", result["fallback_reason"])
        self.assertIn("fallback", result["fallback_reason"])
        # One attempt on the pinned model, one replay — nothing loops.
        self.assertEqual(len(self._requests_on("primary")), 1)
        self.assertEqual(len(self._requests_on("fallback")), 1)
        # The refusal was the hub answering the pin.
        self.assertEqual(
            self._requests_on("primary")[0]["headers"].get(
                "x-claudish-no-failover"), "1")

    def test_a_loaded_hub_never_loops(self):
        # The fallback refuses too: one replay only, the error comes back.
        _HubHandler.modes = {"primary": "refusal", "fallback": "refusal"}
        manager = self._manager([
            self._model("primary", "primary", fallback_model="fallback"),
            self._model("fallback", "fallback", fallback_model="primary"),
        ])

        result = self._call(manager)

        self.assertIn("error", result)
        self.assertEqual(result["fallback_from"], "primary")
        self.assertEqual(len(self._requests_on("primary")), 1)
        self.assertEqual(len(self._requests_on("fallback")), 1)

    def test_ordinary_429_with_the_pin_does_not_trigger_fallback(self):
        _HubHandler.modes = {"primary": "ordinary429", "fallback": "ok"}
        manager = self._manager([
            self._model("primary", "primary", fallback_model="fallback"),
            self._model("fallback", "fallback"),
        ])

        result = self._call(manager)

        self.assertIn("error", result)
        self.assertNotIn("fallback_from", result)
        self.assertNotIn("fallback_reason", result)
        self.assertEqual(len(self._requests_on("fallback")), 0)
        self.assertEqual(len(self._requests_on("primary")), 1)
        self.assertEqual(
            self._requests_on("primary")[0]["headers"].get(
                "x-claudish-no-failover"), "1")

    def test_refusal_marker_without_the_pin_does_not_trigger_fallback(self):
        # thinking=True: the pooled client sends no pin, so a 429 — even one
        # carrying the marker — was not caused by the header.
        _HubHandler.modes = {"primary": "refusal", "fallback": "ok"}
        manager = self._manager([
            self._model("primary", "primary", thinking=True,
                        fallback_model="fallback"),
            self._model("fallback", "fallback"),
        ])

        result = self._call(manager)

        self.assertIn("error", result)
        self.assertNotIn("fallback_from", result)
        self.assertEqual(len(self._requests_on("fallback")), 0)
        self.assertNotIn(
            "x-claudish-no-failover",
            self._requests_on("primary")[0]["headers"])

    def test_operator_header_off_does_not_trigger_fallback(self):
        # An operator-declared header wins: pin is "0", no fallback.
        _HubHandler.modes = {"primary": "refusal", "fallback": "ok"}
        manager = self._manager([
            self._model("primary", "primary",
                        default_headers={"X-Claudish-No-Failover": "0"},
                        fallback_model="fallback"),
            self._model("fallback", "fallback"),
        ])

        result = self._call(manager)

        self.assertIn("error", result)
        self.assertNotIn("fallback_from", result)
        self.assertEqual(len(self._requests_on("fallback")), 0)
        self.assertEqual(
            self._requests_on("primary")[0]["headers"].get(
                "x-claudish-no-failover"), "0")

    def test_without_fallback_model_behaviour_is_unchanged(self):
        _HubHandler.modes = {"primary": "refusal"}
        manager = self._manager([self._model("primary", "primary")])

        result = self._call(manager)

        self.assertIn("error", result)
        self.assertNotIn("fallback_from", result)
        self.assertNotIn("fallback_reason", result)
        self.assertEqual(len(_HubHandler.requests), 1)

    def test_caller_pinned_model_falls_back_and_keeps_the_pin_named(self):
        # A caller's model_override pin is what ran; the fallback names it in
        # fallback_from while model_override keeps naming the pin.
        _HubHandler.modes = {"primary": "refusal", "fallback": "ok",
                             "other": "ok"}
        manager = self._manager([
            self._model("other", "other"),
            self._model("primary", "primary", fallback_model="fallback"),
            self._model("fallback", "fallback"),
        ], agent_model="other")

        result = asyncio.run(manager.call_agent(
            prompt="answer plainly",
            agent_id="agent-a",
            model_override="primary",
            conversation_id="conv-pin-fallback",
        ))

        self.assertIn("response", result, f"call must succeed: {result!r}")
        self.assertEqual(result["model_used"], "fallback")
        self.assertEqual(result["model_override"], "primary")
        self.assertEqual(result["fallback_from"], "primary")
        self.assertEqual(len(self._requests_on("primary")), 1)
        self.assertEqual(len(self._requests_on("fallback")), 1)

    def _timed_call(self, manager, timeout):
        return asyncio.run(manager.call_agent(
            prompt="answer plainly",
            agent_id="agent-a",
            conversation_id="conv-timed",
            timeout=timeout,
        ))

    def test_a_timed_out_replay_names_the_fallback(self):
        # Without it the timeout reads as the pinned model's, which refused.
        _HubHandler.modes = {"primary": "refusal", "fallback": "slow"}
        manager = self._manager([
            self._model("primary", "primary", fallback_model="fallback"),
            self._model("fallback", "fallback"),
        ])

        result = self._timed_call(manager, timeout=1)

        self.assertIn("timed out", result.get("error", ""))
        self.assertEqual(result["fallback_from"], "primary")
        self.assertIn("'fallback'", result["fallback_reason"])

    def test_the_replay_runs_under_the_fallback_models_own_ceiling(self):
        # #3797: a model that declares request_timeout_s is not cancelled by
        # a lower ceiling — the replay's is the fallback model's.
        _HubHandler.modes = {"primary": "refusal", "fallback": "slow"}
        manager = self._manager([
            self._model("primary", "primary", fallback_model="fallback"),
            self._model("fallback", "fallback", request_timeout_s=10),
        ])

        result = self._timed_call(manager, timeout=1)

        self.assertEqual(result.get("response"), "served by fallback",
                         f"call must succeed: {result!r}")

    def test_disabled_fallback_model_is_not_used(self):
        _HubHandler.modes = {"primary": "refusal", "fallback": "ok"}
        manager = self._manager([
            self._model("primary", "primary", fallback_model="fallback"),
            self._model("fallback", "fallback", enabled=False),
        ])

        result = self._call(manager)

        self.assertIn("error", result)
        self.assertNotIn("fallback_from", result)
        self.assertEqual(len(self._requests_on("fallback")), 0)


if __name__ == "__main__":
    unittest.main()

"""Unit tests for per-model default_headers (#4740).

claudish#1055 g4 §2: the nb-* entries must send the claudish lane/seat
attribution headers. Covered here: parsing, round-trip, isolation of a
malformed entry (fail closed for that model only), and the header actually
reaching the wire through the pooled AsyncOpenAI client.
"""
import asyncio
import json
import os
import sys
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from sk_agent_config import AgentConfig, ModelConfig, SKAgentConfig, parse_default_headers

LANE = {"x-claudish-lane": "nb-coder", "X-Claudish-Machine": "myia-ai-01"}


class TestParseDefaultHeaders(unittest.TestCase):
    def test_absent_or_empty_means_none(self):
        self.assertIsNone(parse_default_headers(None))
        self.assertIsNone(parse_default_headers({}))

    def test_valid_mapping_is_kept(self):
        self.assertEqual(parse_default_headers(dict(LANE)), LANE)

    def test_non_string_value_is_refused(self):
        with self.assertRaises(ValueError):
            parse_default_headers({"x-claudish-lane": 7})

    def test_non_mapping_is_refused(self):
        with self.assertRaises(ValueError):
            parse_default_headers(["x-claudish-lane", "nb-coder"])

    def test_invalid_name_is_refused(self):
        with self.assertRaises(ValueError):
            parse_default_headers({"bad name": "v"})

    def test_trailing_newline_in_name_is_refused(self):
        with self.assertRaises(ValueError):
            parse_default_headers({"x-claudish-lane\n": "nb-coder"})

    def test_crlf_injection_is_refused(self):
        with self.assertRaises(ValueError):
            parse_default_headers({"x-claudish-lane": "nb-coder\r\nX-Evil: 1"})


class TestModelConfigRoundTrip(unittest.TestCase):
    def test_declared_round_trip(self):
        m = ModelConfig.from_dict({"id": "nb-minimax", "default_headers": LANE})
        self.assertEqual(m.default_headers, LANE)
        self.assertIsNone(m.default_headers_error)
        again = ModelConfig.from_dict(m.to_dict())
        self.assertEqual(again.default_headers, LANE)

    def test_absent_keeps_legacy_shape(self):
        m = ModelConfig.from_dict({"id": "m"})
        self.assertIsNone(m.default_headers)
        self.assertNotIn("default_headers", m.to_dict())

    def test_rejected_is_kept_verbatim_and_flagged(self):
        raw = {"x-claudish-lane": 7}
        m = ModelConfig.from_dict({"id": "m", "default_headers": raw})
        self.assertIsNotNone(m.default_headers_error)
        # save_config must never destroy the operator's entry
        self.assertEqual(m.to_dict()["default_headers"], raw)


class _CaptureHandler(BaseHTTPRequestHandler):
    seen: list = []

    def do_POST(self):  # noqa: N802 (http.server API)
        length = int(self.headers.get("Content-Length", "0"))
        self.rfile.read(length)
        type(self).seen.append({k.lower(): v for k, v in self.headers.items()})
        body = json.dumps({
            "id": "c1", "object": "chat.completion", "created": 0,
            "model": "x",
            "choices": [{"index": 0, "finish_reason": "stop",
                         "message": {"role": "assistant", "content": "ok"}}],
            "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2},
        }).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


class TestPoolClientHeaders(unittest.TestCase):
    def setUp(self):
        _CaptureHandler.seen = []
        self.server = HTTPServer(("127.0.0.1", 0), _CaptureHandler)
        self.thread = threading.Thread(target=self.server.serve_forever,
                                       daemon=True)
        self.thread.start()
        self.base = f"http://127.0.0.1:{self.server.server_address[1]}/v1"

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()

    def _pool(self):
        from sk_agent import SKAgentManager
        cfg = SKAgentConfig(models=[
            ModelConfig(id="declared", base_url=self.base, model_id="x",
                        default_headers=dict(LANE)),
            ModelConfig(id="undeclared", base_url=self.base, model_id="x"),
            ModelConfig(id="rejected", base_url=self.base, model_id="x",
                        default_headers={"x-claudish-lane": 7},
                        default_headers_error="must be a string"),
        ])
        manager = SKAgentManager(cfg)
        asyncio.run(manager._init_model_pool())
        return manager

    def _call(self, client):
        async def go():
            await client.chat.completions.create(
                model="x", messages=[{"role": "user", "content": "hi"}])
        asyncio.run(go())
        return _CaptureHandler.seen[-1]

    def test_declared_headers_reach_the_wire(self):
        manager = self._pool()
        seen = self._call(manager._openai_clients["declared"])
        self.assertEqual(seen.get("x-claudish-lane"), "nb-coder")
        self.assertEqual(seen.get("x-claudish-machine"), "myia-ai-01")

    def test_undeclared_client_sends_no_lane_header(self):
        manager = self._pool()
        seen = self._call(manager._openai_clients["undeclared"])
        self.assertNotIn("x-claudish-lane", seen)
        self.assertNotIn("x-claudish-machine", seen)

    def test_rejected_model_is_left_out_of_the_pool_only(self):
        manager = self._pool()
        self.assertNotIn("rejected", manager._openai_clients)
        self.assertIn("declared", manager._openai_clients)
        self.assertIn("undeclared", manager._openai_clients)


class _LocalEndpoint(unittest.TestCase):
    """One fake OpenAI endpoint per test; every wire header is captured."""

    def setUp(self):
        _CaptureHandler.seen = []
        self.server = HTTPServer(("127.0.0.1", 0), _CaptureHandler)
        self.thread = threading.Thread(target=self.server.serve_forever,
                                       daemon=True)
        self.thread.start()
        self.base = f"http://127.0.0.1:{self.server.server_address[1]}/v1"

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()


class TestThinkingOffNoFailoverHeader(_LocalEndpoint):
    """roo-extensions#5531 remainder: x-claudish-no-failover: 1 on thinking-off calls.

    claudish#1867/#1839: a thinking-off request the hub failed over to a model
    that reasons anyway came back HTTP 200 with output_tokens: 0 (38 of 66,
    hub log 21/12 22:48Z -> 22/12 20:26Z). The header pins the nominal: it
    serves the request or the hub refuses it (429), and sk-agent's own
    fallback applies. Asserted on the sent header — no real call.
    """

    def _seen(self, **model_kwargs):
        from sk_agent import SKAgentManager
        cfg = SKAgentConfig(models=[
            ModelConfig(id="m", base_url=self.base, model_id="x", **model_kwargs),
        ])
        manager = SKAgentManager(cfg)
        asyncio.run(manager._init_model_pool())
        client = manager._openai_clients["m"]

        async def go():
            await client.chat.completions.create(
                model="x", messages=[{"role": "user", "content": "hi"}])

        asyncio.run(go())
        return _CaptureHandler.seen[-1]

    def test_thinking_off_model_pins_the_nominal(self):
        seen = self._seen(thinking=False)
        self.assertEqual(seen.get("x-claudish-no-failover"), "1")

    def test_thinking_model_sends_no_pin(self):
        seen = self._seen(thinking=True)
        self.assertNotIn("x-claudish-no-failover", seen)

    def test_absent_thinking_is_the_thinking_off_default(self):
        # ModelConfig.thinking defaults to False — the same predicate that
        # injects enable_thinking=false on the request, so the pin follows.
        seen = self._seen()
        self.assertEqual(seen.get("x-claudish-no-failover"), "1")

    def test_declared_headers_survive_the_pin(self):
        seen = self._seen(thinking=False, default_headers=dict(LANE))
        self.assertEqual(seen.get("x-claudish-lane"), "nb-coder")
        self.assertEqual(seen.get("x-claudish-machine"), "myia-ai-01")
        self.assertEqual(seen.get("x-claudish-no-failover"), "1")

    def test_operator_declared_no_failover_wins(self):
        seen = self._seen(thinking=False,
                          default_headers={"X-Claudish-No-Failover": "0"})
        self.assertEqual(seen.get("x-claudish-no-failover"), "0")

    def test_the_pin_is_not_written_into_the_config(self):
        from sk_agent import SKAgentManager
        cfg = SKAgentConfig(models=[
            ModelConfig(id="m", base_url=self.base, model_id="x", thinking=False),
        ])
        manager = SKAgentManager(cfg)
        asyncio.run(manager._init_model_pool())
        model_cfg = manager.config.get_model("m")
        self.assertIsNone(model_cfg.default_headers)
        self.assertNotIn("default_headers", model_cfg.to_dict())


class TestThinkingOffPinOnTheWire(_LocalEndpoint):
    """The real path: manager.call_agent -> pooled client -> HTTP request."""

    def _manager(self):
        from sk_agent import SKAgentManager
        cfg = SKAgentConfig(
            models=[
                ModelConfig(id="off", base_url=self.base, model_id="x",
                            api_key="dummy-key-fake", thinking=False),
                ModelConfig(id="on", base_url=self.base, model_id="x",
                            api_key="dummy-key-fake", thinking=True),
            ],
            agents=[
                AgentConfig(id="agent-off", model="off", system_prompt="x"),
                AgentConfig(id="agent-on", model="on", system_prompt="x"),
            ],
            default_agent="agent-off",
        )
        manager = SKAgentManager(cfg)
        asyncio.run(manager._init_model_pool())
        return manager

    def _call(self, manager, agent_id):
        result = asyncio.run(manager.call_agent(
            prompt="answer plainly", agent_id=agent_id,
            conversation_id=f"conv-{agent_id}",
        ))
        self.assertIn("response", result, f"call must succeed: {result!r}")
        return _CaptureHandler.seen[-1]

    def test_thinking_off_call_agent_sends_the_pin(self):
        seen = self._call(self._manager(), "agent-off")
        self.assertEqual(seen.get("x-claudish-no-failover"), "1")

    def test_thinking_call_agent_sends_no_pin(self):
        seen = self._call(self._manager(), "agent-on")
        self.assertNotIn("x-claudish-no-failover", seen)


if __name__ == "__main__":
    unittest.main()

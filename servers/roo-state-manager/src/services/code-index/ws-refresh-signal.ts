/**
 * Degraded signal of the ws-refresh loop (roo-extensions#5443): the `[DEGRADED]`
 * / `[REPAIRED]` pair, posted on the dashboard of the lane that owns the index
 * in the shape `scripts/diagnostic/check-degraded-escalations.py` reads — the
 * closing post names the opening one by messageId on a `scope:` marker line.
 */
import {
	WS_REFRESH_DEGRADED_AFTER_FAILURES,
	type WsRefreshSignal,
	type WsRefreshState,
} from './ws-refresh-loop.js';

export const WS_REFRESH_SIGNAL_TAG = 'ws-refresh-loop';

/**
 * The closing post's own idempotency key. The dashboard dedups appends on
 * messageId, so it cannot reuse the opening id it names in `scope:`; derived
 * from it, it stays stable across retries (one [REPAIRED] per episode).
 */
export function wsRefreshRepairedMessageId(degradedMessageId: string): string {
	return degradedMessageId.replace(/^ws-refresh-degraded-/, 'ws-refresh-repaired-');
}

/** `machine:workspace` as `resolveWsWriterIdentity` builds it — the lane that owns the index. */
function laneOf(writer: string): { machineId: string; workspace: string } {
	const sep = writer.indexOf(':');
	return sep > 0
		? { machineId: writer.slice(0, sep), workspace: writer.slice(sep + 1) }
		: { machineId: writer, workspace: writer };
}

function oneLine(text: string, max = 400): string {
	const flat = text.replace(/\s+/g, ' ').trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function servedHead(head: string | null): string {
	return head ? head.slice(0, 10) : 'aucun';
}

export function buildWsRefreshDegradedContent(messageId: string, state: Readonly<WsRefreshState>): string {
	const run = state.last_run;
	return [
		`[DEGRADED] ws-index-refresh — la boucle de rafraîchissement de l'index de code échoue sans relâche pour \`${state.workspace_root}\`.`,
		'',
		`- échecs consécutifs : ${state.consecutive_failures} (seuil d'escalade : ${WS_REFRESH_DEGRADED_AFTER_FAILURES})`,
		`- dernier run : ${run ? `${run.status}, terminé le ${run.finished_at}` : 'aucun'}`,
		`- dernière erreur : ${state.last_error ? oneLine(state.last_error) : 'non renseignée'}`,
		`- dernier commit servi : ${servedHead(state.indexed_head)} — le HEAD actuel n'est pas indexé`,
		`- prochain essai automatique : ${state.retry_not_before_ms > 0 ? new Date(state.retry_not_before_ms).toISOString() : 'au prochain tour'}`,
		`- écrivain de l'index : ${state.writer}`,
		'',
		'Ce que cela veut dire : `codebase_search` sur ce workspace sert un index figé au dernier commit servi ; les commits plus récents n\'y sont pas cherchables.',
		'Ce que la lane recommande : lire `ws_refresh_status`, corriger la cause (endpoint d\'embeddings, préfixe de hachage, écrivain, fichier en échec), puis un `index_code_ws` borné si un rattrapage est nécessaire.',
		`Fermeture : seul un \`[REPAIRED]\` de cette lane ferme cette escalade — la boucle le poste elle-même au premier plein succès. \`scope: ${messageId}\``,
	].join('\n');
}

export function buildWsRefreshRepairedContent(messageId: string, state: Readonly<WsRefreshState>): string {
	const run = state.last_run;
	return [
		`[REPAIRED] ws-index-refresh — la boucle de rafraîchissement de l'index de code a de nouveau servi un commit complet pour \`${state.workspace_root}\`.`,
		'',
		`- commit servi : ${servedHead(state.indexed_head)}${run ? ` le ${run.finished_at}, ${run.files_indexed} fichier(s) indexé(s), ${run.points_deleted} point(s) périmé(s) purgé(s)` : ''}`,
		`- échecs consécutifs : ${state.consecutive_failures}`,
		`scope: ${messageId}`,
	].join('\n');
}

export function createWsRefreshDashboardSignal(writer: string): (signal: WsRefreshSignal) => Promise<void> {
	const lane = laneOf(writer);
	return async ({ kind, messageId, state }) => {
		const { roosyncDashboard } = await import('../../tools/roosync/dashboard.js');
		const result = await roosyncDashboard({
			action: 'append',
			type: 'workspace',
			machineId: lane.machineId,
			workspace: lane.workspace,
			author: lane,
			messageId: kind === 'degraded' ? messageId : wsRefreshRepairedMessageId(messageId),
			tags: kind === 'degraded' ? ['DEGRADED', 'WARN', WS_REFRESH_SIGNAL_TAG] : ['REPAIRED', WS_REFRESH_SIGNAL_TAG],
			content: kind === 'degraded'
				? buildWsRefreshDegradedContent(messageId, state)
				: buildWsRefreshRepairedContent(messageId, state),
		});
		if (!result.success) {
			throw new Error(`${kind} signal refused on ${lane.machineId}:${lane.workspace}: ${result.message}`);
		}
	};
}

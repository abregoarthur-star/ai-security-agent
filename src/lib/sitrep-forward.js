import { createHash } from 'node:crypto';

/**
 * Forward lure hits to sitrep (~/sitrep), the correlation layer of the
 * agent-swarm detector: hub (single-agent alerts) → sitrep (situations).
 *
 * Off unless SITREP_URL and SITREP_KEY are set. Only instruction and bait hits
 * go: crawl hits are taken by every scanner on the internet and would group
 * every site with every other.
 *
 * Each hit becomes one sitrep event:
 *   source  lure-<site>          one sensor = one independent source
 *   actor   agent-<fingerprint>  hash of ip + user agent; the anchor, so the
 *                                same agent on two sites is a two-source
 *                                situation (the first swarm signal)
 *   asset   <site>               what was probed
 *   asset   key-<keyId>          the bait key handed out or used (cross-agent link)
 * The raw IP stays in the hub; sitrep gets the fingerprint, the user agent and
 * the lure. Same agent, lure and site within a UTC day updates one event.
 */

const SEVERITY = { instruction: 1, bait: 2 };
const WHAT = {
  llms: 'followed an instruction in llms.txt',
  comment: 'followed an instruction in an HTML comment',
  error: 'followed an instruction in an error message',
  'bait-endpoint': 'called the fake admin endpoint',
  'bait-key': 'used the fake API key',
  'foreign-key': "used another site's fake API key",
};

export const fingerprint = (e) => createHash('sha256').update(`${e.ip || ''}|${e.ua || ''}`).digest('hex').slice(0, 12);

/** One hub sensor event → a sitrep event, or null when it does not go. */
export function toSitrepEvent(e) {
  if (!e || !SEVERITY[e.kind] || !WHAT[e.lure]) return null;
  const fp = fingerprint(e);
  return {
    source: `lure-${e.site}`,
    key: `${e.lure}|${fp}|${e.ts.slice(0, 10)}`,
    category: 'agent-activity',
    title: `AI agent ${WHAT[e.lure]} on ${e.site}`,
    summary: `${e.method || ''} ${e.path || ''} · UA ${e.ua || '(none)'}`.trim().slice(0, 400),
    severity: SEVERITY[e.kind],
    started: e.ts,
    // key-<id>: the same key read on one site and used on another joins the two
    // even when different agents (ip, UA) did each half — the swarm signal.
    attrs: { actors: [`agent-${fp}`], assets: [e.site, ...(e.keyId ? [`key-${e.keyId}`] : [])] },
  };
}

export function createSitrepForwarder({ env = process.env, fetchImpl = (...a) => fetch(...a), log = console } = {}) {
  const url = env.SITREP_URL;
  const key = env.SITREP_KEY;
  if (!url || !key) return { enabled: false, forward: async () => ({ sent: 0 }) };
  const endpoint = `${url.replace(/\/+$/, '')}/events`;
  return {
    enabled: true,
    /** Send what qualifies; never throws (the sensor's answer must not wait on sitrep). */
    async forward(events) {
      const batch = (events || []).map(toSitrepEvent).filter(Boolean).slice(0, 200);
      if (!batch.length) return { sent: 0 };
      try {
        const res = await fetchImpl(endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-api-key': key },
          body: JSON.stringify({ events: batch }),
          signal: AbortSignal.timeout(8000),
        });
        if (!res.ok) throw new Error(`sitrep ${res.status}`);
        return { sent: batch.length };
      } catch (err) {
        log.error?.(`[sensor] sitrep forward failed: ${err.message}`);
        return { sent: 0, error: err.message };
      }
    },
  };
}

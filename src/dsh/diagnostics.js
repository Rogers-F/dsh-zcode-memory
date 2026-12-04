// SPDX-License-Identifier: Apache-2.0
// Project Memory consumes the foreground transcript. Do not append hidden model
// requests to it: ZCode marks those requests skipTranscript and DSH reserves
// appendPluginRecord for first-party experimental packages. Per-generation,
// bounded counters suffice for diagnostics. Never retain messages or tool args.
const recent = new WeakMap();
export function noteMemoryActivity(session, kind, failed = false) {
  const d = recent.get(session) ?? { requests:0, responses:0, toolCalls:0, toolResults:0, toolErrors:0, failures:0 };
  switch (kind) {
    case 'request': d.requests++; break;
    case 'response': d.responses++; break;
    case 'tool-call': d.toolCalls++; break;
    case 'tool-result': d.toolResults++; if(failed) d.toolErrors++; break;
    case 'failure': d.failures++; break;
    default: throw new TypeError('Unknown memory activity');
  }
  recent.set(session,d);
}
export function memoryActivity(session) {
  return { ...(recent.get(session) ?? { requests:0, responses:0, toolCalls:0, toolResults:0, toolErrors:0, failures:0 }) };
}

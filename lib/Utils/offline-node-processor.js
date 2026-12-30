/**
 * Creates a bounded processor for offline stanza nodes.
 * The fourth argument historically was batchSize; an options object is also
 * accepted without changing existing callers.
 */
export function makeOfflineNodeProcessor(nodeProcessorMap, deps, batchSize = 10, options = {}) {
    const opts = typeof batchSize === 'object' && batchSize !== null ? batchSize : options;
    const batchLimit = Math.max(1, Math.min(Number(opts.batchSize ?? batchSize) || 10, 1000));
    const maxQueueSize = Math.max(1, Math.min(Number(opts.maxQueueSize) || 1000, 100000));
    const maxAgeMs = Math.max(1000, Math.min(Number(opts.maxAgeMs) || 10 * 60 * 1000, 24 * 60 * 60 * 1000));
    const nodes = [];
    let head = 0;
    let isProcessing = false;
    const size = () => nodes.length - head;
    const compact = () => {
        if (head > 1024 && head * 2 >= nodes.length) {
            nodes.splice(0, head);
            head = 0;
        }
    };
    const pruneStale = (now = Date.now()) => {
        let dropped = 0;
        while (head < nodes.length && now - nodes[head].enqueuedAt > maxAgeMs) {
            head++;
            dropped++;
        }
        if (dropped) deps.onDropped?.(dropped, 'stale');
        compact();
        return dropped;
    };
    const enqueue = (type, node) => {
        pruneStale();
        if (!deps.isWsOpen()) {
            deps.onDropped?.(1, 'websocket-closed');
            return false;
        }
        if (size() + (isProcessing ? 1 : 0) >= maxQueueSize) {
            deps.onDropped?.(1, 'queue-full');
            deps.onUnexpectedError(new Error(`offline node queue full (${maxQueueSize})`), 'enqueue offline node');
            return false;
        }
        nodes.push({ type, node, enqueuedAt: Date.now() });
        if (isProcessing) return true;
        isProcessing = true;
        const promise = async () => {
            let processedInBatch = 0;
            try {
                while (size() && deps.isWsOpen()) {
                    pruneStale();
                    if (!size()) break;
                    const { type, node } = nodes[head++];
                    compact();
                    const nodeProcessor = nodeProcessorMap.get(type);
                    if (!nodeProcessor) {
                        deps.onUnexpectedError(new Error(`unknown offline node type: ${type}`), 'processing offline node');
                        continue;
                    }
                    const runNode = () => nodeProcessor(node);
                    await (deps.track ? deps.track(runNode, type) : runNode())
                        .catch(err => deps.onUnexpectedError(err, `processing offline ${type}`));
                    processedInBatch++;
                    if (processedInBatch >= batchLimit) {
                        processedInBatch = 0;
                        await deps.yieldToEventLoop();
                    }
                }
                if (!deps.isWsOpen()) pruneStale();
            }
            finally {
                isProcessing = false;
                compact();
            }
        };
        promise().catch(error => deps.onUnexpectedError(error, 'processing offline nodes'));
        return true;
    };
    const clear = () => {
        const dropped = size();
        nodes.length = 0;
        head = 0;
        return dropped;
    };
    return { enqueue, clear, size, pruneStale };
}
//# sourceMappingURL=offline-node-processor.js.map

import { Mutex as AsyncMutex } from 'async-mutex';
export const makeMutex = () => {
    const mutex = new AsyncMutex();
    return {
        mutex(code) {
            return mutex.runExclusive(code);
        }
    };
};
export const makeKeyedMutex = () => {
    const map = new Map();
    let exclusiveTail = Promise.resolve();
    return {
        // Run task after all currently queued keyed work settles, and hold
        // new keyed work until it finishes. Additive; mutex() is unchanged.
        async exclusive(task) {
            const previous = exclusiveTail;
            let release;
            exclusiveTail = new Promise(resolve => { release = resolve; });
            await previous;
            try {
                await Promise.allSettled([...map.values()].map(entry => entry.mutex.waitForUnlock()));
                return await task();
            }
            finally {
                release();
            }
        },
        async mutex(key, task) {
            await exclusiveTail;
            let entry = map.get(key);
            if (!entry) {
                entry = { mutex: new AsyncMutex(), refCount: 0 };
                map.set(key, entry);
            }
            entry.refCount++;
            try {
                return await entry.mutex.runExclusive(task);
            }
            finally {
                entry.refCount--;
                // only delete it if this is still the current entry
                if (entry.refCount === 0 && map.get(key) === entry) {
                    map.delete(key);
                }
            }
        }
    };
};
//# sourceMappingURL=make-mutex.js.map
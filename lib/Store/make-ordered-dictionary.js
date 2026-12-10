export function makeOrderedDictionary(idGetter, options = {}) {
    const maxSize = Math.max(1, Math.min(Number(options.maxSize) || 10000, 1000000));
    const array = [];
    const dict = new Map();
    const get = (id) => dict.get(id);
    const trim = () => {
        while (array.length > maxSize) {
            const removed = array.shift();
            const removedId = idGetter(removed);
            if (dict.get(removedId) === removed) dict.delete(removedId);
        }
    };
    const update = (item) => {
        const id = idGetter(item);
        const existing = dict.get(id);
        if (!existing) return false;
        const idx = array.indexOf(existing);
        if (idx < 0) return false;
        array[idx] = item;
        dict.set(id, item);
        return true;
    };
    const upsert = (item, mode) => {
        const id = idGetter(item);
        if (id === undefined || id === null || id === '') return false;
        if (dict.has(id)) return update(item);
        if (mode === 'append') array.push(item);
        else array.unshift(item);
        dict.set(id, item);
        trim();
        return true;
    };
    const remove = (item) => {
        const id = typeof item === 'object' && item !== null ? idGetter(item) : item;
        const existing = dict.get(id);
        if (!existing) return false;
        const idx = array.indexOf(existing);
        if (idx >= 0) array.splice(idx, 1);
        dict.delete(id);
        return true;
    };
    return {
        array,
        get,
        upsert,
        update,
        remove,
        updateAssign: (id, update) => {
            const item = get(id);
            if (!item || !update || typeof update !== 'object') return false;
            const nextId = idGetter({ ...item, ...update });
            if (nextId !== id && dict.has(nextId)) return false;
            Object.assign(item, update);
            if (nextId !== id) {
                dict.delete(id);
                dict.set(nextId, item);
            }
            return true;
        },
        clear: () => {
            array.splice(0, array.length);
            dict.clear();
        },
        filter: (contain) => {
            for (let i = array.length - 1; i >= 0; i--) {
                if (!contain(array[i])) {
                    const id = idGetter(array[i]);
                    if (dict.get(id) === array[i]) dict.delete(id);
                    array.splice(i, 1);
                }
            }
        },
        toJSON: () => array,
        fromJSON: (newItems) => {
            array.splice(0, array.length);
            dict.clear();
            for (const item of Array.isArray(newItems) ? newItems.slice(-maxSize) : []) {
                const id = idGetter(item);
                if (id === undefined || id === null || id === '' || dict.has(id)) continue;
                array.push(item);
                dict.set(id, item);
            }
            trim();
        }
    };
}
//# sourceMappingURL=make-ordered-dictionary.js.map

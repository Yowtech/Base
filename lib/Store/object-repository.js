export class ObjectRepository {
    constructor(entities = {}, options = {}) {
        this.maxSize = Math.max(1, Math.min(Number(options.maxSize) || 10000, 1000000));
        this.entityMap = new Map();
        const entries = Array.isArray(entities)
            ? entities.map(entity => [entity?.id, entity])
            : Object.entries(entities || {});
        for (const [id, entity] of entries) this.upsertById(id, entity);
    }
    findById(id) {
        return this.entityMap.get(id);
    }
    findAll() {
        return Array.from(this.entityMap.values());
    }
    upsertById(id, entity) {
        if (id === undefined || id === null || id === '' || !entity || typeof entity !== 'object') {
            return this.entityMap;
        }
        if (this.entityMap.has(id)) this.entityMap.delete(id);
        this.entityMap.set(id, { ...entity });
        while (this.entityMap.size > this.maxSize) {
            this.entityMap.delete(this.entityMap.keys().next().value);
        }
        return this.entityMap;
    }
    deleteById(id) {
        return this.entityMap.delete(id);
    }
    count() {
        return this.entityMap.size;
    }
    clear() {
        this.entityMap.clear();
    }
    toJSON() {
        return this.findAll();
    }
    fromJSON(entities) {
        this.entityMap.clear();
        const entries = Array.isArray(entities)
            ? entities.map(entity => [entity?.id, entity])
            : Object.entries(entities || {});
        for (const [id, entity] of entries) this.upsertById(id, entity);
    }
}
//# sourceMappingURL=object-repository.js.map

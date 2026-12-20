export default class Resolver { constructor() { this.fns = {}; } define(n, f) { this.fns[n] = f; } getDefinitions() { return this.fns; } }

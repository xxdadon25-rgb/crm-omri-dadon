// A minimal stand-in for PostgREST and GoTrue, for the login-routing test.
//
// WHAT IT IS: the query builder the application actually uses, translated to
// SQL and sent to a real PostgreSQL (PGlite) through window.__sql. Every
// statement runs as the `authenticated` role with the JWT claim set, so the
// agent read policies from 03_agent_read_rls really apply — the role the app
// resolves comes from rows the database owns, which is the whole point.
//
// WHAT IT IS NOT: GoTrue. There is no password check here; the session is
// handed in. Password verification is a separate concern and is not what this
// test claims to cover.
//
// Anything the builder does not support THROWS. A silent empty result would
// look like a pass.

const sql = (text, params) => globalThis.__sql(text, params);
const q = (ident) => `"${String(ident).replace(/"/g, '""')}"`;

class Query {
  constructor(table) {
    this.table = table;
    this.filters = [];
    this.params = [];
    this.cols = "*";
    this.head = false;
    this.wantCount = false;
    this.orderBy = null;
    this.limitN = null;
    this.single = null;
  }
  select(cols = "*", opts = {}) {
    this.cols = cols && cols !== "*" ? cols.split(",").map((c) => q(c.trim())).join(", ") : "*";
    if (opts.count) this.wantCount = true;
    if (opts.head) this.head = true;
    return this;
  }
  eq(col, val) { this.params.push(val); this.filters.push(`${q(col)} = $${this.params.length}`); return this; }
  neq(col, val) { this.params.push(val); this.filters.push(`${q(col)} <> $${this.params.length}`); return this; }
  gt(col, val) { this.params.push(val); this.filters.push(`${q(col)} > $${this.params.length}`); return this; }
  is(col, val) {
    if (val !== null) throw new Error(`fake-postgrest: .is(${col}, ${val}) unsupported`);
    this.filters.push(`${q(col)} is null`); return this;
  }
  in(col, arr) {
    if (!arr.length) { this.filters.push("false"); return this; }
    const ph = arr.map((v) => { this.params.push(v); return `$${this.params.length}`; });
    this.filters.push(`${q(col)} in (${ph.join(",")})`); return this;
  }
  order(col, opts = {}) { this.orderBy = `${q(col)} ${opts.ascending === false ? "desc" : "asc"}`; return this; }
  limit(n) { this.limitN = n; return this; }
  maybeSingle() { this.single = "maybe"; return this; }
  single() { this.single = "one"; return this; }

  get _sql() {
    const where = this.filters.length ? ` where ${this.filters.join(" and ")}` : "";
    if (this.head && this.wantCount) return `select count(*)::int as c from ${q(this.table)}${where}`;
    const order = this.orderBy ? ` order by ${this.orderBy}` : "";
    const lim = this.limitN != null ? ` limit ${Number(this.limitN)}`
              : this.single ? " limit 2" : "";
    return `select ${this.cols} from ${q(this.table)}${where}${order}${lim}`;
  }

  then(resolve, reject) {
    if (globalThis.__qsDebug) globalThis.__qsLog(`from(${this.table}) -> ${this._sql} | ${JSON.stringify(this.params)}`);
    sql(this._sql, this.params).then((res) => {
      if (globalThis.__qsDebug) globalThis.__qsLog(`   <- ${res.rows.length} row(s)`);
      if (this.head && this.wantCount) return resolve({ data: null, count: res.rows[0].c, error: null });
      const rows = res.rows;
      if (this.single) {
        if (rows.length > 1 && this.single === "maybe") {
          return resolve({ data: null, error: { code: "PGRST116", message: "more than one row" } });
        }
        return resolve({ data: rows[0] ?? null, error: null });
      }
      resolve({ data: rows, count: this.wantCount ? rows.length : null, error: null });
    }, (e) => resolve({ data: null, error: { message: String(e.message || e), code: e.code } }));
    return { catch: reject };
  }
}

export const supabase = {
  from: (table) => new Query(table),
  rpc: async (name, args = {}) => {
    const keys = Object.keys(args || {});
    const call = keys.length
      ? `${q(name)}(${keys.map((k, i) => `${k} => $${i + 1}`).join(", ")})`
      : `${q(name)}()`;
    try {
      const res = await sql(`select * from ${call}`, keys.map((k) => args[k]));
      // A single scalar-returning function gives one column; the app reads
      // either a row set or that value, exactly as PostgREST hands it over.
      if (res.rows.length === 1 && Object.keys(res.rows[0]).length === 1) {
        const only = Object.values(res.rows[0])[0];
        return { data: only, error: null };
      }
      return { data: res.rows, error: null };
    } catch (e) {
      return { data: null, error: { message: String(e.message || e), code: e.code } };
    }
  },
  auth: {
    async getSession() { return { data: { session: globalThis.__session ?? null } }; },
    async getUser() {
      const s = globalThis.__session;
      return s ? { data: { user: s.user }, error: null }
               : { data: { user: null }, error: { message: "no session" } };
    },
    onAuthStateChange(cb) {
      // INITIAL_SESSION, the way the real client announces an existing session.
      Promise.resolve().then(() => cb("INITIAL_SESSION", globalThis.__session ?? null));
      return { data: { subscription: { unsubscribe() {} } } };
    },
    async signOut() { globalThis.__session = null; return { error: null }; },
    async updateUser() { return { error: null }; },
    async signInWithPassword() { throw new Error("fake-postgrest: no password auth here"); },
  },
  channel: () => ({ on() { return this; }, subscribe() { return this; } }),
  removeChannel: () => {},
  functions: { invoke: async () => ({ data: null, error: { message: "no edge functions here" } }) },
};

export default supabase;

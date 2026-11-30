/**
 * Drop-in replacement for the base44 SDK.
 * Exports `base44` with the same `.entities.*` and `.auth.*` shape so no
 * other file in the codebase needs to change its import or call site.
 */
import { supabase } from './supabaseClient';
import {
  scopeUserId, mustUseReader, readViaReader, refuseAgentWrite, agentWrite,
} from '@/lib/agentScope';

// ─── helpers ──────────────────────────────────────────────────────────────────

function parseSort(sort) {
  if (!sort) return { column: 'created_date', ascending: false };
  if (sort.startsWith('-')) return { column: sort.slice(1), ascending: false };
  return { column: sort, ascending: true };
}

function throwIfError(error) {
  if (error) throw Object.assign(new Error(error.message), { status: error.code });
}

// ─── entity factory ───────────────────────────────────────────────────────────

function makeEntityMethods(tableName) {
  return {
    /**
     * list(sort?, limit?, offset?)
     *   sort   – "-created_date" | "name" | null
     *   limit  – max rows (default: unlimited)
     *   offset – for pagination
     */
    async list(sort, limit, offset) {
      // AN AGENT READS THE OWNER'S ROWS, not its own — it owns none. What it
      // may see of them is decided by the agent policies and by the shielded
      // readers, never by this filter.
      if (await mustUseReader(tableName)) return readViaReader(tableName);
      const scopedTo = await scopeUserId();
      const { column, ascending } = parseSort(sort);
      let q = supabase.from(tableName).select('*').eq('user_id', scopedTo).order(column, { ascending });
      if (limit) q = q.limit(limit);
      if (offset != null && limit) q = q.range(offset, offset + limit - 1);
      const { data, error } = await q;
      throwIfError(error);
      return data ?? [];
    },

    /**
     * filter(conditions, sort?)
     *   conditions – { field: value, ... }  (null value uses IS NULL)
     */
    async filter(conditions = {}, sort) {
      if (await mustUseReader(tableName)) {
        // The reader has no WHERE clause of its own, so the conditions are
        // applied to what it returned. It already returns only the rows this
        // agent is allowed.
        const rows = await readViaReader(tableName);
        return rows.filter((row) => Object.entries(conditions).every(
          ([k, v]) => v === null ? row[k] == null : row[k] === v));
      }
      const scopedTo = await scopeUserId();
      const { column, ascending } = parseSort(sort);
      let q = supabase.from(tableName).select('*').eq('user_id', scopedTo).order(column, { ascending });
      for (const [key, value] of Object.entries(conditions)) {
        q = value === null ? q.is(key, null) : q.eq(key, value);
      }
      const { data, error } = await q;
      throwIfError(error);
      return data ?? [];
    },

    /** get(id) – single record by primary key */
    async get(id) {
      if (await mustUseReader(tableName)) {
        const rows = await readViaReader(tableName);
        const found = rows.find((r) => r.id === id);
        if (!found) throw Object.assign(new Error('not found'), { status: 'PGRST116' });
        return found;
      }
      const { data, error } = await supabase
        .from(tableName).select('*').eq('id', id).single();
      throwIfError(error);
      return data;
    },

    /** create(payload) – insert and return the new record */
    async create(payload) {
      // The writes the owner approved for an agent go through their RPCs, so
      // the original screens keep working; everything else is refused in
      // words, where the CRM asked. The database refuses it either way.
      const handled = await agentWrite(tableName, 'create', null, payload);
      if (handled) return handled.row;
      await refuseAgentWrite(tableName, 'יצירה');
      const { data: { user } } = await supabase.auth.getUser();
      const { data, error } = await supabase
        .from(tableName).insert({ ...payload, user_id: user?.id }).select().single();
      throwIfError(error);
      return data;
    },

    /** update(id, payload) – patch and return the updated record */
    async update(id, payload) {
      const handled = await agentWrite(tableName, 'update', id, payload);
      if (handled) return handled.row;
      await refuseAgentWrite(tableName, 'עדכון');
      const { data: { user } } = await supabase.auth.getUser();
      const { data, error } = await supabase
        .from(tableName).update({ ...payload, user_id: user?.id }).eq('id', id).select().single();
      throwIfError(error);
      return data;
    },

    /** delete(id) */
    async delete(id) {
      const handled = await agentWrite(tableName, 'delete', id, null);
      if (handled) return;
      await refuseAgentWrite(tableName, 'מחיקה');
      const { error } = await supabase.from(tableName).delete().eq('id', id).select();
      throwIfError(error);
    },
  };
}

// ─── entities ─────────────────────────────────────────────────────────────────

const entities = {
  Customer:           makeEntityMethods('customers'),
  Product:            makeEntityMethods('products'),
  Order:              makeEntityMethods('orders'),
  Invoice:            makeEntityMethods('invoices'),
  Quote:              makeEntityMethods('quotes'),
  Supplier:           makeEntityMethods('suppliers'),
  Payment:            makeEntityMethods('payments'),
  CrmTask:            makeEntityMethods('crm_tasks'),
  Category:           makeEntityMethods('categories'),
  InventoryMovement:  makeEntityMethods('inventory_movements'),
  Notification:       makeEntityMethods('notifications'),
  ImportLog:          makeEntityMethods('import_logs'),
  InvoiceLog:         makeEntityMethods('invoice_logs'),
  CreditNote:         makeEntityMethods('credit_notes'),
  BusinessSettings:   makeEntityMethods('business_settings'),
  Expense:            makeEntityMethods('expenses'),
};

// ─── auth ─────────────────────────────────────────────────────────────────────

const auth = {
  /** Returns a user object shaped like the old base44 user */
  async me() {
    const { data: { user }, error } = await supabase.auth.getUser();
    if (error || !user) throw error ?? new Error('Not authenticated');
    return {
      id: user.id,
      email: user.email,
      full_name: user.user_metadata?.full_name || user.email?.split('@')[0] || 'User',
      role: user.user_metadata?.role || 'user',
    };
  },

  async loginViaEmailPassword(email, password) {
    const { error } = await supabase.auth.signInWithPassword({ email, password });
    if (error) throw error;
  },

  loginWithProvider(provider, redirectPath = '/') {
    supabase.auth.signInWithOAuth({
      provider,
      options: { redirectTo: `${window.location.origin}${redirectPath}` },
    });
  },

  async register({ email, password }) {
    const { error } = await supabase.auth.signUp({
      email,
      password,
      options: { emailRedirectTo: `${window.location.origin}/` },
    });
    if (error) throw error;
  },

  async verifyOtp({ email, otpCode }) {
    const { data, error } = await supabase.auth.verifyOtp({
      email,
      token: otpCode,
      type: 'email',
    });
    if (error) throw error;
    return data?.session ? { access_token: data.session.access_token } : null;
  },

  async resendOtp(email) {
    const { error } = await supabase.auth.resend({ type: 'signup', email });
    if (error) throw error;
  },

  async resetPasswordRequest(email) {
    const { error } = await supabase.auth.resetPasswordForEmail(email, {
      redirectTo: `${window.location.origin}/reset-password`,
    });
    if (error) throw error;
  },

  /** Called after user lands on /reset-password via the email link */
  async resetPassword({ newPassword }) {
    const { error } = await supabase.auth.updateUser({ password: newPassword });
    if (error) throw error;
  },

  /** No-op shim – Supabase handles tokens internally */
  setToken() {},

  async logout(redirectUrl) {
    await supabase.auth.signOut();
    window.location.href = redirectUrl || '/login';
  },

  redirectToLogin() {
    window.location.href = '/login';
  },
};

// ─── export ───────────────────────────────────────────────────────────────────

const integrations = {
  Core: {
    UploadFile: async () => { throw new Error("UploadFile is not supported in this version"); },
    ExtractDataFromUploadedFile: async () => { throw new Error("ExtractDataFromUploadedFile is not supported in this version"); },
    SendEmail: async () => { throw new Error("SendEmail is not supported — use /api/send-email instead"); },
  },
};

export const base44 = { entities, auth, integrations };

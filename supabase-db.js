/* supabase-db.js
 * Makes the site store chat, comments and admin-panel changes in Supabase,
 * with live updates (Realtime + a 15s safety poll). Also saves users.
 * Needs supabase-js loaded first. Run supabase-setup.sql once before using.
 */
(function () {
  const SUPABASE_URL = "https://wmmjgehgzcydbezsikmo.supabase.co";
  const SUPABASE_KEY = "sb_publishable_aDz2hKBqNu8n1Jk0qPvLeQ_cSXFYYtb"; // publishable key (safe in the browser). Never put the secret key here.

  const ok = SUPABASE_KEY && window.supabase;
  if (!ok) { console.warn("Supabase not configured: add the publishable key."); return; }
  const sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY);

  const pin = () => { if (!window.__pin) throw new Error("Admin PIN required"); return window.__pin; };
  const rpc = async (fn, args) => { const { error } = await sb.rpc(fn, args); if (error) throw error; };

  // load() now + whenever the table changes (Realtime) + every 15s as a safety net
  function watch(table, filter, load) {
    let t = null;
    const run = () => { clearTimeout(t); t = setTimeout(load, 150); };
    load();
    const cfg = { event: "*", schema: "public", table };
    if (filter) cfg.filter = filter;
    const ch = sb.channel("w-" + table + "-" + Math.random().toString(36).slice(2)).on("postgres_changes", cfg, run).subscribe();
    const poll = setInterval(load, 15000);
    return () => { clearInterval(poll); clearTimeout(t); sb.removeChannel(ch); };
  }

  // Small Firestore-style layer so the existing page code works unchanged.
  const db = {
    collection(path) {
      const room = (path.match(/^rooms\/(.+)\/msgs$/) || [])[1];
      if (room) {
        let lim = 300;
        const q = {
          limit(n) { lim = n; return q; },
          onSnapshot(next, err) {
            return watch("messages", "room=eq." + room, async () => {
              const { data, error } = await sb.from("messages").select("*").eq("room", room).order("ts", { ascending: false }).limit(lim);
              if (error) { err && err(error); return; }
              next({ docs: data.map(r => ({ id: r.ts + "_" + r.uid, exists: true,
                data: () => ({ t: r.text, n: r.name, uid: r.uid, ts: Number(r.ts) }) })) });
            });
          },
          doc(id) {
            return {
              async set(d) {
                const { error } = await sb.from("messages").insert({ room, uid: d.uid, name: d.n, text: d.t, ts: d.ts });
                if (error) throw error;
              },
              async delete() {
                const i = id.indexOf("_");
                await rpc("admin_delete_message", { p_pin: pin(), p_room: room, p_ts: Number(id.slice(0, i)), p_uid: id.slice(i + 1) });
              }
            };
          }
        };
        return q;
      }
      if (path === "thumbs") {
        return {
          onSnapshot(next, err) {
            return watch("thumbs", null, async () => {
              const { data, error } = await sb.from("thumbs").select("key,data");
              if (error) { err && err(error); return; }
              next({ docs: data.map(r => ({ id: r.key, exists: true, data: () => ({ u: r.data }) })) });
            });
          },
          doc(k) {
            return {
              async set(d) { await rpc("admin_set_thumb", { p_pin: pin(), p_key: k, p_data: d.u }); },
              async delete() { await rpc("admin_delete_thumb", { p_pin: pin(), p_key: k }); }
            };
          }
        };
      }
      throw new Error("Unknown collection " + path);
    },
    doc(path) {
      if (path !== "site/config") throw new Error("Unknown doc " + path);
      return {
        onSnapshot(next, err) {
          return watch("site_config", null, async () => {
            const { data, error } = await sb.from("site_config").select("data").eq("id", 1).maybeSingle();
            if (error) { err && err(error); return; }
            next({ exists: !!data, data: () => (data ? data.data : undefined) });
          });
        },
        async set(d) { await rpc("admin_set_config", { p_pin: pin(), p_data: d }); }
      };
    }
  };

  // The page calls claude.use("db"); on a normal host there is no window.claude, so provide it.
  if (!window.claude) window.claude = { use: async n => (n === "db" ? db : null) };

  // ----- save visitors into the "users" table (after they pick a name) -----
  const get = k => { try { return localStorage.getItem(k) || ""; } catch (e) { return ""; } };
  const set = (k, v) => { try { localStorage.setItem(k, v); } catch (e) {} };
  async function sync() {
    const uid = get("uid"), name = get("nm");
    if (!uid || !name) return;
    const sig = uid + "|" + name;
    if (get("sb_sig") === sig) return;
    const { error } = await sb.from("users").upsert({ uid, name }, { onConflict: "uid" });
    if (error) console.warn("Could not save user:", error.message); else set("sb_sig", sig);
  }
  document.addEventListener("DOMContentLoaded", () => {
    ["send", "sendC"].forEach(fn => {
      const orig = window[fn];
      if (typeof orig !== "function") return;
      window[fn] = async function () { const r = await orig.apply(this, arguments); sync(); return r; };
    });
    sync();
  });
})();

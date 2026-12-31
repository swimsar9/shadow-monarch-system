/* THE SYSTEM · private cloud sync. Local quest data is always retained. */
window.HUNTER_CLOUD = (() => {
  'use strict';
  const PROJECT_URL = 'https://nvihmalcdfhtjkhreask.supabase.co';
  const PUBLISHABLE_KEY = 'sb_publishable_BHfOgyUTVhijbkkENksClQ_xmbVykq-';
  const TABLE = 'hunter_cloud_saves';
  const LINKED_KEY = 'shadow-monarch-linked-cloud-account-v1';
  const pendingKey = id => 'shadow-monarch-pending-cloud-edits-v1-' + id;
  const copy = value => JSON.parse(JSON.stringify(value));
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const safe = x => String(x == null ? '' : x).replace(/[&<>"']/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
  const cloneState = s => ({entries:copy(s.entries || {}),bonuses:copy(s.bonuses || []),bosses:copy(s.bosses || []),rank:s.rank || 'C',targets:copy(s.targets || {})});
  let client = null, user = null, linked = false, cloudExists = false, remoteRev = 0;
  let lastLocal = null, pending = [], flushing = false, loading = false, message = '', busy = false;
  let flushTimer = 0, pollTimer = 0, lastSyncAt = '';

  const app = () => window.HUNTER_APP;
  const local = () => cloneState(app().snapshot());
  const render = () => { if (app() && app().currentView() === 'settings') app().refresh(); };
  const say = msg => { message = msg; render(); };
  const readPending = id => {
    try {const v = JSON.parse(localStorage.getItem(pendingKey(id)) || '[]');return Array.isArray(v) ? v : [];} catch {return [];}
  };
  const storePending = id => {
    try {localStorage.setItem(pendingKey(id),JSON.stringify(pending));}
    catch {say('Could not store offline edits. Download a JSON backup to protect progress.');}
  };
  const linkedId = () => {try {return localStorage.getItem(LINKED_KEY);}catch{return null;}};
  const saveLinked = id => {localStorage.setItem(LINKED_KEY,id);};
  const hasChanges = delta => Object.keys(delta.entries).length > 0 || Object.keys(delta.other).length > 0;
  const fieldDiff = (before, after) => {
    const set = {}, remove = [];
    for (const k of new Set([...Object.keys(before || {}),...Object.keys(after || {})])) {
      if (!(k in (after || {}))) remove.push(k);
      else if (!same(before ? before[k] : undefined,after[k])) set[k] = copy(after[k]);
    }
    return {set,remove};
  };
  const diff = (before, after) => {
    const delta = {entries:{},other:{}};
    for (const date of new Set([...Object.keys(before.entries),...Object.keys(after.entries)])) {
      if (!(date in after.entries)) delta.entries[date] = {delete:true};
      else {
        const changes = fieldDiff(before.entries[date] || {},after.entries[date]);
        if (Object.keys(changes.set).length || changes.remove.length) delta.entries[date] = changes;
      }
    }
    for (const k of ['bonuses','bosses','rank']) if (!same(before[k],after[k])) delta.other[k] = copy(after[k]);
    if (!same(before.targets,after.targets)) delta.other.targets = fieldDiff(before.targets,after.targets);
    return delta;
  };
  const applyPatch = (s, delta) => {
    const state = cloneState(s);
    for (const [date,changes] of Object.entries(delta.entries || {})) {
      if (changes.delete) {delete state.entries[date];continue;}
      const entry = {...(state.entries[date] || {}),...(changes.set || {})};
      for (const key of changes.remove || []) delete entry[key];
      state.entries[date] = entry;
    }
    for (const [k,v] of Object.entries(delta.other || {})) {
      if (k === 'targets') {
        state.targets = {...state.targets,...(v.set || {})};
        for (const name of v.remove || []) delete state.targets[name];
      } else if (['bonuses','bosses','rank'].includes(k)) state[k] = copy(v);
    }
    return state;
  };
  const preserveLocalBeforeReplace = () => {
    const backup = {version:2,...local()};
    const blob = new Blob([JSON.stringify(backup,null,2)],{type:'application/json'});
    const a = document.createElement('a');
    const url = URL.createObjectURL(blob);
    a.href = url;a.download = 'shadow-monarch-pre-cloud-backup-'+new Date().toISOString().slice(0,10)+'.json';
    document.body.appendChild(a);a.click();a.remove();
    setTimeout(() => URL.revokeObjectURL(url),1000);
  };
  // Never cloud-save a downloaded backup without a signed-in owner and an explicit link.
  const setLocal = value => {
    app().applyCloudState(cloneState(value));
    lastLocal = local();
  };
  const fetchRow = async () => {
    if (!client || !user) throw Error('Not signed in');
    const res = await client.from(TABLE).select('progress,revision').eq('user_id',user.id).maybeSingle();
    if (res.error) throw res.error;
    return res.data;
  };
  const cloudError = error => {
    const text = (error && error.message) || String(error);
    if (/schema cache|does not exist|not found|permission denied|PGRST205|42P01/i.test(text)) {
      say('Cloud database not ready. Run the setup SQL in Supabase first. Your local progress is safe.');
    } else say('Cloud temporarily unavailable: '+text+'. Local progress and pending edits are retained.');
  };
  const queueFlush = () => {
    if (flushTimer) clearTimeout(flushTimer);
    flushTimer = setTimeout(() => {flushTimer = 0;flush().catch(cloudError);},500);
  };
  const onLocalChange = current => {
    const next = cloneState(current);
    if (!lastLocal) {lastLocal = next;return;}
    const patch = diff(lastLocal,next);
    lastLocal = next;
    const id = linkedId();
    if (!id || !hasChanges(patch)) return;
    // Persist edits EVEN IF the Supabase SDK, login, or internet is unavailable.
    if (user && user.id === id && linked) {
      pending.push(patch);storePending(id);queueFlush();
    } else {
      const edits = readPending(id);edits.push(patch);
      try {localStorage.setItem(pendingKey(id),JSON.stringify(edits));} catch {}
    }
  };
  const flush = async () => {
    if (!client || !user || !linked || flushing || !pending.length || !navigator.onLine) return;
    flushing = true;
    const id = user.id;
    const chunk = pending.slice();
    try {
      // Fetch latest cloud revision before composing patches to avoid overwriting other devices.
      let applied = false;
      for (let attempt = 0; attempt < 5; attempt++) {
        const row = await fetchRow();
        if (!row) throw Error('No cloud save exists; reconnect this device from Settings.');
        let merged = cloneState(row.progress || {});
        for (const delta of chunk) merged = applyPatch(merged,delta);
        const result = await client.from(TABLE)
          .update({progress:merged})
          .eq('user_id',id)
          .eq('revision',row.revision)
          .select('revision').maybeSingle();
        if (result.error) throw result.error;
        if (!result.data) continue; // revision conflict: fetch again and merge
        remoteRev = result.data.revision;
        pending.splice(0,chunk.length);storePending(id);
        // Include edits made locally while awaiting the network.
        let current = merged;
        for (const delta of pending) current = applyPatch(current,delta);
        setLocal(current);
        lastSyncAt = new Date().toLocaleTimeString([], {hour:'numeric',minute:'2-digit'});
        say(pending.length ? 'Cloud synchronized; a few new changes are uploading.' : 'Cloud synced · '+lastSyncAt);
        applied = true;
        break;
      }
      if (!applied) throw Error('Simultaneous update conflict. Your edits are queued for retry.');
    } catch (err) {cloudError(err);}
    finally {flushing = false;if(pending.length && navigator.onLine) setTimeout(queueFlush,4000);}
  };
  const refreshCloud = async () => {
    if (!client || !user || !linked || loading || flushing || !navigator.onLine) return;
    if (pending.length) return flush();
    loading = true;
    try {
      const row = await fetchRow();
      if (!row) {say('Cloud save not found. Local progress has not been changed.');return;}
      // A local change may have arrived while the remote read was in flight.
      // Never replace that edit with an older cloud snapshot.
      if (pending.length) {queueFlush();return;}
      if (row.revision !== remoteRev) {
        remoteRev = row.revision;
        setLocal(row.progress || {});
        lastSyncAt = new Date().toLocaleTimeString([], {hour:'numeric',minute:'2-digit'});
        say('Updated from another device · '+lastSyncAt);
      }
    } catch (e) {cloudError(e);}
    finally {loading = false;}
  };
  const connectUser = async nextUser => {
    if (!nextUser) {
      user = null;linked = false;cloudExists = false;remoteRev = 0;pending = [];
      say('Signed out. Your progress remains in this browser.');
      return;
    }
    if (user && user.id === nextUser.id) return;
    user = nextUser;linked = linkedId() === user.id;
    pending = linked ? readPending(user.id) : [];
    say('Checking your private cloud save…');
    try {
      const row = await fetchRow();
      if (!user || user.id !== nextUser.id) return;
      cloudExists = !!row;
      remoteRev = row ? row.revision : 0;
      if (!linked) {
        say(row ? 'Cloud save found. Link this device to load it safely.' : 'Cloud is empty. Upload this device’s progress to begin syncing.');
      } else if (!row) {
        linked = false;
        say('Cloud save is missing. Your local data has not been changed.');
      } else if (pending.length) {
        await flush();
      } else {
        setLocal(row.progress || {});
        lastSyncAt = new Date().toLocaleTimeString([], {hour:'numeric',minute:'2-digit'});
        say('Automatic cloud sync active · '+lastSyncAt);
      }
    } catch (e) {cloudError(e);}
  };
  const register = async () => {
    if (!window.supabase || !window.supabase.createClient) {say('Cloud sign-in library is unavailable. Check your connection; local progress still works.');return;}
    client = window.supabase.createClient(PROJECT_URL,PUBLISHABLE_KEY,{auth:{persistSession:true,autoRefreshToken:true,detectSessionInUrl:true}});
    client.auth.onAuthStateChange((event,session)=>{
      if (event === 'SIGNED_OUT') setTimeout(()=>connectUser(null),0);
      else if (session && session.user) setTimeout(()=>connectUser(session.user),0);
    });
    try {
      const {data,error} = await client.auth.getSession();
      if (error) throw error;
      if (data.session && data.session.user) await connectUser(data.session.user);
      else say('Cloud saving is optional until you sign in.');
    } catch(e) {cloudError(e);}
  };
  const start = () => {
    lastLocal = local();
    register().catch(cloudError);
    pollTimer = setInterval(refreshCloud,20000);
    window.addEventListener('online',()=>{if(linked) refreshCloud();});
    document.addEventListener('visibilitychange',()=>{if(!document.hidden && linked) refreshCloud();});
    document.addEventListener('click',event=>{
      const b = event.target.closest('[data-cloud-action]');
      if (!b) return;
      const action = b.dataset.cloudAction;
      if (busy) return;
      (async()=>{
        busy = true;
        try {
          if (action === 'signin' || action === 'signup') {
            if (!client) throw Error('Cloud sign-in library unavailable. Try refreshing while online.');
            const email = document.getElementById('cloud-email')?.value.trim();
            const password = document.getElementById('cloud-password')?.value;
            if (!email || !password || password.length < 8) throw Error('Enter your email and a password of at least 8 characters.');
            if (action === 'signin') {
              const {error} = await client.auth.signInWithPassword({email,password});
              if (error) throw error;
              say('Signed in. Checking cloud saves…');
            } else {
              const {data,error} = await client.auth.signUp({email,password,options:{emailRedirectTo:location.origin+location.pathname}});
              if (error) throw error;
              say(data.session ? 'Account created. Connecting…' : 'Check your email to confirm your account, then return here and sign in.');
            }
          } else if (action === 'signout') {
            if (!client) throw Error('Cloud library unavailable');
            const {error} = await client.auth.signOut();
            if (error) throw error;
          } else if (action === 'link') {
            if (!user || !cloudExists) throw Error('No cloud save found for this account.');
            if (!confirm('Link this device and load its cloud progress? A JSON backup of this device will download first.')) return;
            preserveLocalBeforeReplace();
            // Do not replace the user's local save until the newest cloud row has been fetched.
            const row = await fetchRow();
            if (!row) throw Error('Cloud save not found');
            saveLinked(user.id);linked = true;cloudExists = true;pending = [];
            remoteRev = row.revision;setLocal(row.progress || {});
            say('Device linked. Progress will now sync automatically.');
          } else if (action === 'seed') {
            if (!user || cloudExists) throw Error('Cloud save already exists for this account.');
            if (!confirm('Create your first cloud save using progress from THIS device? This will enable automatic syncing.')) return;
            const value = local();
            const {data,error} = await client.from(TABLE).insert({user_id:user.id,progress:value}).select('revision').single();
            if (error) throw error;
            saveLinked(user.id);linked = true;cloudExists = true;pending = [];
            remoteRev = data.revision;lastLocal = local();
            say('Cloud save created! Your progress is now backed up.');
          } else if (action === 'refresh') {
            await refreshCloud();
          }
        } catch(e) {cloudError(e);}
        finally {busy = false;render();}
      })();
    });
  };
  const renderPanel = () => {
    const heading = '<section class="card"><div class="today-top"><h2>☁️ Hunter Cloud Save</h2><span class="tag">'+(linked ? 'SYNC ON' : user ? 'SIGN IN COMPLETE' : 'OPTIONAL')+'</span></div>';
    const info = '<p class="hint" style="margin:10px 0">Your existing browser progress remains available. Sync uses a private row protected by Supabase sign-in and RLS.</p>';
    const status = '<p class="hint" aria-live="polite">'+safe(message)+'</p>';
    if (!client) return heading+info+status+'</section>';
    if (!user) return heading+info+
      '<div class="fields two"><label class="field"><span>Email</span><input id="cloud-email" type="email" autocomplete="email" placeholder="you@example.com"></label>'+
      '<label class="field"><span>Password (8+ characters)</span><input id="cloud-password" type="password" autocomplete="current-password" placeholder="Your private password"></label></div>'+
      '<div class="actions" style="margin:12px 0">'+
      '<button class="button small" type="button" data-cloud-action="signin">Sign in</button>'+
      '<button class="button small outline" type="button" data-cloud-action="signup">Create Hunter account</button></div>'+
      '<p class="hint">Use the same Hunter login on both devices. Your Supabase dashboard login is separate from this app login.</p>'+status+'</section>';
    const identity = '<p class="hint" style="margin:11px 0">Hunter account: <strong>'+safe(user.email)+'</strong></p>';
    const controls = linked ? '<p class="hint">Changes upload automatically and other devices are checked about every 20 seconds while open. Offline edits remain queued on this device.</p>'+
      '<div class="actions" style="margin-top:12px"><button class="button small outline" type="button" data-cloud-action="refresh">Check for updates</button>'+
      '<button class="button small outline" type="button" data-cloud-action="signout">Sign out</button></div>'
      : '<div class="actions" style="margin:12px 0">'+
       (cloudExists ? '<button class="button small" type="button" data-cloud-action="link">Load cloud save onto this device</button>' :
        '<button class="button small" type="button" data-cloud-action="seed">Back up this device to cloud</button>')+
        '<button class="button small outline" type="button" data-cloud-action="signout">Sign out</button></div>';
    return heading+info+identity+controls+status+'</section>';
  };
  return {start,onLocalChange,renderPanel};
})();

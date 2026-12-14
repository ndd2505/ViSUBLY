"use strict";
// "Tải từ MEGA": a mega.nz file or folder link (pasted, or sent by the Chrome extension) lists its videos; the chosen
// ones go to the download queue (main.js mega:enqueue, mega-runner.js), into the download folder or the Kho riêng.
// The link's key stays in the main process after listing: this window only sends the link back with the handles.

const mg = { open: false, link: "", loading: false, error: "", data: null, pick: new Set(), toVault: false, vaultGroup: "", vaultNewName: "", busy: false, seq: 0 };

function megaModalKey() {
  if (!mg.open) return "";
  return `mega:${mg.loading ? "loading" : mg.error && !mg.data ? "error" : "list"}`;
}

function openMegaDialog(link) {
  const text = String(link || "").trim();
  if (!text) return;
  Object.assign(mg, { open: true, link: /^https?:\/\//i.test(text) ? text : `https://${text}`, loading: true, error: "", data: null, pick: new Set(), busy: false, vaultNewName: "" });
  mg.toVault = Boolean(state.settings && state.settings.downloadToVault);
  mg.vaultGroup = (state.capture && state.capture.lastVaultGroup) || "";
  if (state.intro && typeof dismissIntro === "function") dismissIntro();
  render();
  loadMegaList();
}

async function loadMegaList() {
  const seq = ++mg.seq;
  mg.loading = true;
  mg.error = "";
  render();
  let result;
  try {
    result = await desktop.mega.list(mg.link);
  } catch (error) {
    result = { ok: false, error: (error && error.message) || "" };
  }
  if (seq !== mg.seq || !mg.open) return;
  mg.loading = false;
  if (!result || !result.ok) {
    mg.error = (result && result.error) || "Không đọc được link MEGA.";
    mg.data = null;
  } else {
    mg.data = result;
    mg.link = result.link || mg.link;
    // Every video not already in the queue is ticked.
    mg.pick = new Set(megaVideos().filter((f) => !f.queued).map((f) => f.handle));
  }
  render();
}

function closeMegaDialog() {
  if (mg.busy) return;
  mg.seq += 1;
  Object.assign(mg, { open: false, loading: false, data: null, error: "", pick: new Set() });
  render();
}

function megaVideos() {
  const files = (mg.data && mg.data.files) || [];
  return files.filter((f) => f.video).sort((a, b) => String(a.path).localeCompare(String(b.path), "vi") || String(a.name).localeCompare(String(b.name), "vi", { numeric: true }));
}

function megaGoesToVault() {
  return Boolean(mg.toVault) && typeof vaultAcceptsDownloads === "function" && vaultAcceptsDownloads();
}

function megaVaultGroup() {
  if (typeof V_NEW_GROUP === "undefined" || mg.vaultGroup !== V_NEW_GROUP) return mg.vaultGroup || "";
  const name = String(mg.vaultNewName || "").trim().slice(0, 200);
  return name || null;
}

function renderMegaVaultRow() {
  const st = typeof vs !== "undefined" ? vs.st : null;
  if (!st || !st.configured) return "";
  const ready = vaultAcceptsDownloads();
  const value = Boolean(mg.toVault && ready);
  const format = (st.prefs && st.prefs.format) || "keep";
  const how = format === "hevc" ? "nén HEVC" : format === "av1" ? "nén AV1" : "giữ nguyên định dạng";
  const note = !ready ? "Kho riêng chưa sẵn sàng. Mở mục Kho riêng để kiểm tra."
    : st.locked ? `Tải xong sẽ chờ bạn mở khoá Kho rồi chuyển vào (${how}).`
    : `Tải xong tự chuyển vào Kho (${how}), không để lại file ở thư mục tải.`;
  let folder = "";
  if (value) {
    if (!vs.items && !vs.loadingItems && typeof vaultReady === "function" && vaultReady() && typeof loadVaultItems === "function") setTimeout(loadVaultItems, 0);
    const names = typeof vaultGroupNames === "function" ? vaultGroupNames() : [];
    if (mg.vaultGroup && mg.vaultGroup !== V_NEW_GROUP && !names.includes(mg.vaultGroup)) names.push(mg.vaultGroup);
    const opt = (v, label) => `<option value="${escapeAttr(v)}" ${mg.vaultGroup === v ? "selected" : ""}>${escapeHtml(label)}</option>`;
    folder = `
      <div class="capture-folder">
        <label class="capture-folder-row"><span>Vào thư mục</span>
          <select class="input" data-mega-group ${mg.busy ? "disabled" : ""}>
            ${opt("", "Video lẻ (không thuộc thư mục)")}
            ${names.map((n) => opt(n, n)).join("")}
            ${opt(V_NEW_GROUP, "Thư mục mới…")}
          </select>
        </label>
        ${mg.vaultGroup === V_NEW_GROUP ? `<input class="input" id="megaVaultNewName" data-mega-newname placeholder="Tên thư mục mới" value="${escapeAttr(mg.vaultNewName)}" maxlength="200" autocomplete="off" ${mg.busy ? "disabled" : ""}>` : ""}
        ${st.locked ? `<span class="capture-folder-note">Kho đang khoá nên chưa hiện các thư mục có sẵn. Mở khoá Kho để chọn.</span>` : ""}
      </div>`;
  }
  return `
    <div class="capture-vault ${value ? "is-on" : ""}">
      <span class="capture-vault-icon" aria-hidden="true">${icon("lock", { size: 16 })}</span>
      <div class="capture-vault-text">
        <strong>Lưu thẳng vào Kho riêng</strong>
        <span>${escapeHtml(note)}</span>
      </div>
      <button type="button" class="switch ${value ? "is-on" : ""}" role="switch" aria-checked="${value}" aria-label="Lưu thẳng vào Kho riêng" data-mega="toggle-vault" ${mg.busy || !ready ? "disabled" : ""}><span class="switch-knob"></span></button>
      ${folder}
    </div>`;
}

function renderMegaRow(file) {
  const on = mg.pick.has(file.handle);
  return `
    <label class="mega-row ${on ? "is-on" : ""}">
      <input type="checkbox" data-mega-pick="${escapeAttr(file.handle)}" ${on ? "checked" : ""} ${mg.busy ? "disabled" : ""}>
      <span class="mega-row-text">
        <strong title="${escapeAttr(file.name)}">${escapeHtml(file.name)}</strong>
        ${file.path ? `<span class="muted" title="${escapeAttr(file.path)}">${escapeHtml(file.path)}</span>` : ""}
      </span>
      ${file.queued ? `<span class="vault-tag">Đã có trong danh sách tải</span>` : ""}
      <span class="mega-row-size">${escapeHtml(formatBytes(file.size))}</span>
    </label>`;
}

function renderMegaDialog() {
  if (!mg.open) return "";
  const videos = megaVideos();
  const picked = videos.filter((f) => mg.pick.has(f.handle));
  const pickedBytes = picked.reduce((sum, f) => sum + (Number(f.size) || 0), 0);
  const others = mg.data ? mg.data.files.length - videos.length : 0;
  const allOn = videos.length > 0 && picked.length === videos.length;
  const toVault = megaGoesToVault();
  const dir = typeof currentDownloadDir === "function" ? currentDownloadDir() : "";
  const sub = mg.data && mg.data.kind === "folder" ? mg.data.title : "";
  let body;
  if (mg.loading) {
    body = `<div class="mega-state"><span class="spinner" aria-hidden="true"></span><span>Đang đọc danh sách file trên MEGA…</span></div>`;
  } else if (!mg.data) {
    body = `
      <div class="note is-danger" role="alert"><strong>Không mở được link.</strong> ${escapeHtml(mg.error)}</div>`;
  } else {
    body = `
      <div class="source-card">
        <span class="thumb source-thumb mega-thumb">${icon(mg.data.kind === "folder" ? "folder" : "video", { size: 20 })}</span>
        <div class="source-text">
          <strong title="${escapeAttr(mg.data.title || "")}">${escapeHtml(mg.data.title || "MEGA")}</strong>
          <span>${escapeHtml([`mega.nz`, `${videos.length} video`, others ? `${others} file khác (ảnh, tài liệu…) không hiện` : "", mg.data.unreadable ? `${mg.data.unreadable} file không đọc được tên` : ""].filter(Boolean).join(" · "))}</span>
        </div>
      </div>
      ${videos.length ? `
      <div class="mega-tools">
        <label class="mega-all"><input type="checkbox" data-mega-all ${allOn ? "checked" : ""} ${mg.busy ? "disabled" : ""}><span>Chọn tất cả</span></label>
        <span class="muted">Đã chọn ${picked.length}/${videos.length}${pickedBytes ? ` · ${escapeHtml(formatBytes(pickedBytes))}` : ""}</span>
      </div>
      <div class="mega-list">${videos.map(renderMegaRow).join("")}</div>` : `<div class="vault-imp-empty muted">Link này không có video nào.</div>`}
      ${renderMegaVaultRow()}
      ${toVault ? "" : `
      <div class="save-row">
        <span class="save-dir">Lưu vào <strong title="${escapeAttr(dir)}">${escapeHtml(dir || "thư mục mặc định")}${sub ? ` › ${escapeHtml(sub)}` : ""}</strong></span>
        <button type="button" class="btn outline small" data-action="change-download-dir" ${mg.busy ? "disabled" : ""}>Đổi thư mục</button>
      </div>`}
      <p class="mega-hint muted">MEGA cho mỗi máy tải vài GB rồi bắt chờ một lúc. Khi đó ViSUBLY tự tải tiếp đúng giờ MEGA cho, phần đã tải được giữ lại.</p>
      ${mg.error ? `<div class="inline-error" role="alert">${escapeHtml(mg.error)}</div>` : ""}`;
  }
  const canGo = Boolean(mg.data) && picked.length > 0 && !mg.busy;
  return `
    <div class="dialog-overlay">
      <section class="dialog mega-dialog" role="dialog" aria-modal="true" aria-labelledby="megaTitle" data-mega-dialog>
        <div class="dialog-head">
          <div class="dialog-titles">
            <div class="dialog-tags"><span class="tag-accent">TỪ MEGA</span></div>
            <h2 id="megaTitle" class="dialog-title">Tải video từ MEGA</h2>
          </div>
          <button type="button" class="icon-btn filled" data-mega="close" aria-label="Đóng" title="Đóng (Esc)" ${mg.busy ? "disabled" : ""}>${icon("x", { size: 16 })}</button>
        </div>
        ${body}
        <div class="dialog-actions">
          ${!mg.loading && !mg.data ? `<button type="button" class="btn secondary" data-mega="retry">Thử lại</button>` : ""}
          <button type="button" class="btn ghost" data-mega="close" ${mg.busy ? "disabled" : ""}>Bỏ qua</button>
          ${mg.data ? `
          <button type="button" class="btn secondary" data-mega="queue" ${canGo ? "" : "disabled"}>Thêm vào hàng đợi</button>
          <button type="button" class="btn primary" data-mega="start" ${canGo ? "" : "disabled"}>${mg.busy ? '<span class="spinner" aria-hidden="true"></span>' : icon("download", { size: 16 })}<span>Tải ${picked.length} video</span></button>` : ""}
        </div>
      </section>
    </div>`;
}

async function submitMegaDialog(start) {
  if (!mg.data || mg.busy) return;
  const handles = megaVideos().filter((f) => mg.pick.has(f.handle)).map((f) => f.handle);
  if (!handles.length) return;
  const toVault = megaGoesToVault();
  const group = toVault ? megaVaultGroup() : "";
  if (group === null) {
    mg.error = "Nhập tên thư mục mới trong Kho riêng.";
    render();
    return;
  }
  mg.busy = true;
  mg.error = "";
  render();
  let result;
  try {
    result = await desktop.mega.enqueue({ link: mg.link, handles, toVault, vaultGroup: group || "", start });
  } catch (error) {
    result = { ok: false, error: (error && error.message) || "" };
  }
  mg.busy = false;
  if (result && result.state && typeof syncDownloadState === "function") syncDownloadState(result.state);
  if (!result || !result.ok) {
    mg.error = (result && result.error) || "Không thêm được video.";
    render();
    return;
  }
  if (toVault && state.capture) state.capture.lastVaultGroup = group || "";
  const parts = [`Đã thêm ${result.added} video từ MEGA`];
  if (result.skipped) parts.push(`${result.skipped} video đã có trong danh sách`);
  if (result.error) parts.push(result.error);
  showToast(parts.join(" · "));
  closeMegaDialog();
}

document.addEventListener("click", (event) => {
  const el = event.target.closest("[data-mega]");
  if (!el || el.disabled) return;
  const what = el.dataset.mega;
  if (what === "close") return closeMegaDialog();
  if (what === "retry") return loadMegaList();
  if (what === "queue") return submitMegaDialog(false);
  if (what === "start") return submitMegaDialog(true);
  if (what === "toggle-vault") {
    mg.toVault = !mg.toVault;
    mg.error = "";
    return render();
  }
  return undefined;
});

document.addEventListener("change", (event) => {
  const t = event.target;
  if (!t || !t.closest || !t.closest("[data-mega-dialog]")) return;
  if (t.matches("[data-mega-pick]")) {
    if (t.checked) mg.pick.add(t.dataset.megaPick);
    else mg.pick.delete(t.dataset.megaPick);
    render();
  } else if (t.matches("[data-mega-all]")) {
    mg.pick = t.checked ? new Set(megaVideos().map((f) => f.handle)) : new Set();
    render();
  } else if (t.matches("[data-mega-group]")) {
    mg.vaultGroup = t.value;
    mg.error = "";
    render();
    if (t.value === V_NEW_GROUP) setTimeout(() => { const input = document.getElementById("megaVaultNewName"); if (input) input.focus(); }, 0);
  }
});

document.addEventListener("input", (event) => {
  const t = event.target;
  if (t && t.matches && t.matches("[data-mega-newname]")) mg.vaultNewName = t.value;
});

if (desktop.mega && typeof desktop.mega.onIncoming === "function") {
  desktop.mega.onIncoming((payload) => {
    if (payload && payload.link) openMegaDialog(payload.link);
  });
}

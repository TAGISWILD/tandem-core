const $ = (id) => document.getElementById(id);
let selectionToken = null,
  previewBackend = null;
const sessionIDs = new Map();
let pendingJob = null;
async function api(route, body = {}) {
  const response = await fetch(route, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? "Request failed");
  return data;
}
function message(text) {
  $("notice").textContent = text;
}
async function snapshot() {
  const data = await api("/api/snapshot");
  $("login").hidden = true;
  $("workspace").hidden = false;
  for (const [id, rows] of [
    ["profile", data.profiles.map((p) => ({ value: p.id, text: p.label }))],
    ["backend", data.backends.map((id) => ({ value: id, text: id }))],
  ]) {
    const select = $(id),
      before = select.value;
    select.replaceChildren(
      ...rows.map((row) => {
        const option = document.createElement("option");
        option.value = row.value;
        option.textContent = row.text;
        return option;
      }),
    );
    if (rows.some((r) => r.value === before)) select.value = before;
  }
  $("jobs").replaceChildren(
    ...data.jobs.map((job) => {
      const row = document.createElement("div");
      row.className = "job";
      const label = document.createElement("strong");
      label.textContent = job.profile;
      const state = document.createElement("span");
      state.className = "state " + job.state;
      state.textContent = job.state;
      const meta = document.createElement("small");
      meta.textContent =
        job.id.slice(0, 8) +
        " · " +
        new Date(job.created).toLocaleTimeString() +
        (job.reason ? " · " + job.reason : "");
      const button = document.createElement("button");
      button.className = "secondary";
      const active = ["queued", "starting", "running"].includes(job.state);
      button.textContent = active ? "Cancel" : "Forget request";
      button.onclick = () =>
        action(async () => {
          await api(active ? "/api/cancel" : "/api/forget", { id: job.id });
          await snapshot();
        });
      row.append(label, state, meta, button);
      return row;
    }),
  );
  if (!data.jobs.length)
    $("jobs").textContent =
      "No jobs queued. Configure a profile, then describe a task.";
}
async function action(fn) {
  try {
    message("");
    await fn();
  } catch (e) {
    message(e.message);
  }
}
$("login-form").onsubmit = (event) => {
  event.preventDefault();
  action(async () => {
    await api("/api/login", { token: $("token").value });
    $("token").value = "";
    await snapshot();
  });
};
$("job-form").onsubmit = (event) => {
  event.preventDefault();
  action(async () => {
    const profile = $("profile").value,
      prompt = $("prompt").value;
    const key = JSON.stringify([profile, prompt]);
    if (!pendingJob || pendingJob.key !== key)
      pendingJob = { key, id: crypto.randomUUID() };
    await api("/api/jobs", { profile, prompt, request_id: pendingJob.id });
    pendingJob = null;
    $("prompt").value = "";
    await snapshot();
  });
};
async function parallax(operation, args = {}, backend = $("backend").value) {
  if (!sessionIDs.has(backend)) sessionIDs.set(backend, crypto.randomUUID());
  return api("/api/parallax", {
    backend,
    operation,
    arguments: { session_id: sessionIDs.get(backend), ...args },
  });
}
function renderHandoff(data) {
  const meta = data.understanding;
  const title = meta
    ? `Revision ${meta.revision_no} · ${meta.author} · ${new Date(meta.created_at).toLocaleString()}`
    : "No authored understanding saved";
  const labels = meta?.labels?.length
    ? `Warnings: ${meta.labels.join(", ")}`
    : "";
  const content =
    data.content_preview ||
    data.content ||
    (data.already_holder
      ? "This controller session already holds the selected task."
      : "No content available. Check the private Parallax approval.");
  const parts = [title, labels, content];
  if (data.captured_reasoning) parts.push(data.captured_reasoning);
  if (data.change_impact?.text)
    parts.push("Code changes since the saved commit", data.change_impact.text);
  if (data.reread_required)
    parts.push("State changed during continuation. Read again before acting.");
  if (data.took_over)
    parts.unshift("Ownership transferred to this Tandem session.");
  $("handoff").textContent = parts.filter(Boolean).join("\n\n");
}
$("status").onclick = () =>
  action(async () => {
    const data = await parallax("status");
    const task = data.selected_task;
    $("handoff").textContent = task
      ? `Task ${task.task_id}\n${task.state} · ownership generation ${task.holder_generation}\nHolder: ${task.holder?.adapter ?? "none"}\nPreview the handoff to inspect saved understanding.`
      : "No task selected in this workspace.";
  });
$("preview").onclick = () =>
  action(async () => {
    selectionToken = null;
    $("accept").disabled = true;
    const backend = $("backend").value;
    const data = await parallax("preview", {}, backend);
    if ($("backend").value !== backend) return;
    renderHandoff(data);
    selectionToken = data.selection_token;
    previewBackend = backend;
    $("accept").disabled = !selectionToken;
  });
$("backend").onchange = () => {
  selectionToken = null;
  $("accept").disabled = true;
  $("handoff").textContent = "Select a workspace to inspect.";
};
$("accept").onclick = () =>
  action(async () => {
    if (!selectionToken || previewBackend !== $("backend").value)
      throw new Error("Preview this workspace again");
    $("accept").disabled = true;
    const data = await parallax("accept", { selection_token: selectionToken });
    selectionToken = null;
    renderHandoff(data);
  });
$("refresh").onclick = () => action(snapshot);
$("logout").onclick = () =>
  action(async () => {
    await api("/api/logout");
    $("workspace").hidden = true;
    $("login").hidden = false;
    $("jobs").replaceChildren();
    $("handoff").textContent = "";
  });
setInterval(() => {
  if (!$("workspace").hidden) action(snapshot);
}, 3000);

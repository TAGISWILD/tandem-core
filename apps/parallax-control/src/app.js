const $ = (id) => document.getElementById(id);
let selectionToken = null,
  previewBackend = null;
let pendingJob = null;
let linkedHandoff = null;
let pendingCreation = null;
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
      label.textContent =
        job.profile + (job.handoff ? " · " + job.handoff.backend : "");
      const state = document.createElement("span");
      state.className = "state " + job.state;
      state.textContent = job.state;
      const meta = document.createElement("small");
      meta.textContent =
        job.id.slice(0, 8) +
        " · " +
        new Date(job.created).toLocaleTimeString() +
        (job.reason ? " · " + job.reason : "") +
        (job.handoff
          ? ` · task ${job.handoff.task_id} · understanding ${job.handoff.understanding_id}`
          : "");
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
    const handoff = $("use-handoff").checked ? linkedHandoff : null;
    if ($("use-handoff").checked && !handoff)
      throw new Error("Preview a saved understanding first");
    const key = JSON.stringify([profile, prompt, handoff]);
    if (!pendingJob || pendingJob.key !== key)
      pendingJob = { key, id: crypto.randomUUID() };
    await api("/api/jobs", {
      profile,
      prompt,
      handoff,
      request_id: pendingJob.id,
    });
    pendingJob = null;
    $("prompt").value = "";
    $("use-handoff").checked = false;
    await snapshot();
  });
};
async function parallax(operation, args = {}, backend = $("backend").value) {
  return api("/api/parallax", {
    backend,
    operation,
    arguments: args,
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
    $("tasks").replaceChildren(
      ...(data.open_tasks ?? []).map((task) => {
        const option = document.createElement("option");
        option.value = task.task_id;
        option.textContent = `${task.task_id} · ${task.state}`;
        return option;
      }),
    );
    if (task) $("tasks").value = task.task_id;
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
    linkedHandoff =
      data.task_id && data.understanding?.understanding_id
        ? {
            backend,
            task_id: data.task_id,
            understanding_id: data.understanding.understanding_id,
          }
        : null;
    $("handoff-reference").textContent = linkedHandoff
      ? `Reference: task ${linkedHandoff.task_id} / understanding ${linkedHandoff.understanding_id}`
      : "No saved understanding reference in this preview.";
    selectionToken = data.selection_token;
    previewBackend = backend;
    $("accept").disabled = !selectionToken;
  });
$("create-task-form").onsubmit = (event) => {
  event.preventDefault();
  action(async () => {
    const backend = $("backend").value;
    const goal = $("goal").value;
    const key = JSON.stringify([backend, goal]);
    if (!pendingCreation || pendingCreation.key !== key)
      pendingCreation = { key, id: crypto.randomUUID() };
    await api("/api/parallax", {
      backend,
      operation: "start",
      arguments: { goal },
      request_id: pendingCreation.id,
    });
    pendingCreation = null;
    $("goal").value = "";
    $("backend").onchange();
    message(
      "Task created. Queue its first agent, then preview the understanding it saves.",
    );
  });
};
$("select-task").onclick = () =>
  action(async () => {
    if (!$("tasks").value) throw new Error("Load status first");
    await parallax("select", { task_id: $("tasks").value });
    $("backend").onchange();
    message(
      "Task selected. Preview its current understanding before continuing.",
    );
  });
$("backend").onchange = () => {
  linkedHandoff = null;
  $("use-handoff").checked = false;
  $("handoff-reference").textContent =
    "Preview a saved understanding to attach its ID.";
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
    $("backend").onchange();
    pendingJob = null;
  });
setInterval(() => {
  if (!$("workspace").hidden) action(snapshot);
}, 3000);

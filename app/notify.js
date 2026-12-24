function createNotifier(show) {
  let previous = new Set(), project;
  return ({ agents = {}, tasks = [], down = [] }, { focused, language, projectDir }) => {
    if (project !== projectDir) { previous = new Set(); project = projectDir; }
    const pending = new Map();
    const tr = language === "tr";
    for (const [agent, state] of Object.entries(agents)) {
      if (state.status === "approval") pending.set(`agent:${agent}`, tr ? `${agent} onayınızı bekliyor.` : `${agent} is waiting for your approval.`);
      if (state.status === "stalled") pending.set(`stalled:${agent}`, tr ? `${agent} dürtmelere yanıt vermiyor; terminaline bak.` : `${agent} does not respond to nudges; check its terminal.`);
      if (state.status === "quota") pending.set(`quota:${agent}`, tr ? `${agent} kotası doldu; işlerini başka ajana verebilirsiniz.` : `${agent} is out of quota; you can hand its work to another agent.`);
    }
    for (const agent of down) pending.set(`down:${agent}`, tr ? `${agent} kapandı.` : `${agent} exited.`);
    const flows = Object.values(agents).map((a) => a.flow).filter(Boolean);
    if (flows.length && flows.every((f) => f === "ALL_DONE")) pending.set("done", tr ? "Takım işi bitirdi." : "The team has finished.");
    for (const task of tasks) {
      if (task.status === "DISPUTE") pending.set(`task:${task.id}`, tr ? `#${task.id} kararınızı bekliyor: ${task.title}` : `#${task.id} needs your decision: ${task.title}`);
    }
    const fresh = [...pending].filter(([key]) => !previous.has(key));
    previous = new Set(pending.keys());
    if (!focused) for (const [, body] of fresh) show({ title: "DuoReview", body });
  };
}

module.exports = { createNotifier };

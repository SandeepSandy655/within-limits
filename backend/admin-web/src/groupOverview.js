import { groupProximity } from "./proximitySummary.js";

export function monitoringGroups(groups = [], monitors = [], now = Date.now()) {
  return groups.map(group => {
    const proximity = groupProximity(group, monitors, now);
    let label, tone = "neutral", priority = 0;
    if (proximity.alerts) {
      label = `${proximity.alerts} ${proximity.alerts === 1 ? "member needs" : "members need"} a check`;
      tone = "alert"; priority = 3;
    } else if (group.status === "attention") {
      label = "Checkpoint update needed"; tone = "attention"; priority = 2;
    } else if (proximity.missing) {
      label = "Monitoring separation"; tone = "watching"; priority = 1;
    } else if (proximity.together) {
      label = "Everyone in range"; tone = "confirmed";
    } else if (proximity.linked) {
      label = "Proximity unconfirmed";
    } else {
      label = group.status === "waiting" ? "Awaiting first scan" : "Proximity devices not linked";
    }
    return { group, proximity, label, tone, priority, needsAttention: priority >= 2 };
  }).sort((a, b) => b.priority - a.priority || b.proximity.alerts - a.proximity.alerts);
}

import { monitoringGroups } from "./groupOverview.js";
import GroupStatus from "./GroupStatus.jsx";
import { latestArrivals } from "./arrivals.js";

const scanTime = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

export default function DashboardHome({ data, groupOverview, onRoutes, onGroups, onHistory, onNewRoute, onOpenGroup }) {
  const people = data.groups.reduce((sum, group) => sum + group.members.length, 0);
  const completed = data.routes.reduce((sum, route) => sum + (route.completedGroups || 0), 0);
  const overview = groupOverview || monitoringGroups(data.groups, data.proximityMonitors || []);
  const attention = overview.filter(item => item.needsAttention);
  const first = attention[0];
  const routesById = new Map(data.routes.map(route => [route.id, route]));
  const scans = data.routes.flatMap(route => latestArrivals(route, data.groups, 4, data.completedTrips || [])
    .map(scan => ({ ...scan, route }))).sort((a, b) => Date.parse(b.observedAt) - Date.parse(a.observedAt)).slice(0, 4);
  return <div className="dashboard-home">
    <section className="home-welcome">
      <div><h2>Group monitoring</h2>
        <p>Check group proximity and follow arrivals along each route.</p>
        <div className="home-actions"><button className="primary-button" onClick={onGroups}>View active groups <span aria-hidden="true">→</span></button>
          <button className="quiet-button" onClick={() => onRoutes()}>Manage routes</button></div>
      </div>
      <div className={`home-ready ${first ? "needs-attention" : ""}`}>
        <span className="home-ready-icon" aria-hidden="true">{first ? "!" : "◎"}</span>
        <h3>{first ? `${attention.length} ${attention.length === 1 ? "group needs" : "groups need"} a check` : data.groups.length ? "Monitoring in progress" : "Awaiting a first scan"}</h3>
        <p>{first ? `${first.group.name} · ${first.label}` : data.groups.length ? `${people} people on a route. Select a group to see its latest checkpoint and signal.` : "Choose a route and scan a card at its first checkpoint to begin."}</p>
        {first && <button className="quiet-button" onClick={() => onOpenGroup(first.group)}>Review group <span aria-hidden="true">→</span></button>}
      </div>
    </section>
    <section className="home-stats" aria-label="Workspace summary">
      <button onClick={onGroups}><span>Active groups</span><strong>{data.groups.length}</strong><small>{people} people on a route</small></button>
      <button onClick={() => onRoutes()}><span>Saved routes</span><strong>{data.routes.length}</strong><small>{data.routes.reduce((sum, route) => sum + route.checkpoints.length, 0)} checkpoints configured</small></button>
      <button onClick={onHistory}><span>Completed groups</span><strong>{completed}</strong><small>Saved in route history</small></button>
    </section>
    <div className="home-panels">
      <section className="home-panel" aria-labelledby="home-active"><div className="home-panel-heading">
        <h2 id="home-active">Active groups</h2>{overview.length > 5 && <button className="text-button" onClick={onGroups}>See all</button>}
      </div>
        {overview.slice(0, 5).map(status => {
          const { group } = status;
          const route = routesById.get(group.routeId);
          return <button className="home-route home-group" key={group.id} onClick={() => onOpenGroup(group)}>
            <span className="group-avatar">{group.name.slice(0, 1)}</span>
            <span><strong>{group.name}</strong><small>{route?.name || "Route unavailable"} · {group.members.length} active</small>
              <GroupStatus status={status}/></span>
            {route && <span className="home-progress"><small>{group.completedCheckpoints || 0} of {route.checkpoints.length} checkpoints</small>
              <progress aria-label={`Checkpoints completed by ${group.name}`} value={group.completedCheckpoints || 0} max={route.checkpoints.length || 1}/></span>}
          </button>;
        })}
        {!overview.length && <div className="home-empty"><h3>No active groups</h3><p>Scan a card at the entrance or add a group to start a trip.</p></div>}
      </section>
      <section className="home-panel" aria-labelledby="home-scans"><div className="home-panel-heading"><h2 id="home-scans">Latest checkpoint scans</h2></div>
        {scans.map(scan => <button key={`${scan.route.id}-${scan.memberId}`} className="home-scan" onClick={() => onRoutes(scan.route.id, scan.checkpointId)}>
          <span className="scan-marker" aria-hidden="true" />
          <span><strong>{scan.memberName} {scan.exited ? "exited at" : scan.registered ? "registered at" : "reached"} {scan.checkpointName}</strong>
            <small>{scan.route.name} · {scan.groupName}</small></span>
          <time dateTime={scan.observedAt}>{scanTime.format(new Date(scan.observedAt))}</time>
        </button>)}
        {!scans.length && <p className="home-empty">The first checkpoint scan will appear here.</p>}
      </section>
    </div>
    <section className="home-panel home-saved" aria-labelledby="home-routes"><div className="home-panel-heading">
      <h2 id="home-routes">Your routes</h2><button className="text-button" onClick={onNewRoute}>+ New route</button></div>
      {data.routes.map(route => <button className="home-route" key={route.id} onClick={() => onRoutes(route.id)}>
        <span className="home-route-number" aria-hidden="true">↗</span>
        <span><strong>{route.name}</strong><small>{route.region} · {route.checkpoints.length} checkpoints</small></span>
        <span className="row-arrow" aria-hidden="true">→</span></button>)}
      {!data.routes.length && <p className="home-empty">Create your first route and add its checkpoints in walking order.</p>}
    </section>
  </div>;
}

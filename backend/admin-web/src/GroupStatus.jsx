export default function GroupStatus({ status }) {
  return <span className={`group-state group-state-${status.tone}`}>{status.label}</span>;
}

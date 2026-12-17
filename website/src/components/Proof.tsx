// Verified numbers only, counted up by React Bits CountUp.
import CountUp from '../rb/CountUp/CountUp';

const stats = [
  { to: 500, label: 'Rust tests, all passing' },
  { to: 122, label: 'interface tests that drive the real app' },
  { to: 27, label: 'editor extensions, each a switch' },
  { to: 31, label: 'MB installer, no admin prompt' },
];

export default function Proof() {
  return (
    <dl className="proof">
      {stats.map((s) => (
        <div key={s.label}>
          <dt>
            <CountUp to={s.to} duration={1.6} className="proof-n" />
          </dt>
          <dd>{s.label}</dd>
        </div>
      ))}
    </dl>
  );
}

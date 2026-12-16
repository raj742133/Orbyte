// The floating navigation: React Bits PillNav, themed for the night band.
import PillNav from '../rb/PillNav';

export default function SiteNav({ active }: { active: string }) {
  return (
    <div className="site-nav">
      <PillNav
        logo="/icon.png"
        logoAlt="Orbyte"
        logoHref="/"
        ariaLabel="Main"
        activeHref={active}
        items={[
          { label: 'Features', href: '/features/' },
          { label: 'Download', href: '/download/' },
          { label: 'Changelog', href: '/changelog/' },
          { label: 'GitHub', href: 'https://github.com/raj742133/Orbyte' },
        ]}
        theme="dark"
        surface="glass"
        layout="joined"
        size="md"
        hoverEffect="glide"
        indicator="dot"
      />
    </div>
  );
}

// The statement: React Bits ScrollReveal brings the words into focus as the cobalt band scrolls through.
import ScrollReveal from '../rb/ScrollReveal';

export default function Statement() {
  return (
    <ScrollReveal baseOpacity={0.12} enableBlur blurStrength={6} baseRotation={2} textClassName="statement-text">
      Orbyte is a Windows workspace where agents propose and you decide. Every edit is a patch you approve, every run is recorded, and the editor, terminal, preview and boards sit in one window.
    </ScrollReveal>
  );
}

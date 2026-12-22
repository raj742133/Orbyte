import { Button } from '@astryxdesign/core/Button';
import { useState } from 'react';
import { Icon } from './icons';

export function CopyButton({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  return (
    <Button
      variant="ghost"
      label={done ? 'Copied' : 'Copy'}
      icon={<Icon name={done ? 'check' : 'copy'} />}
      onClick={() => {
        void navigator.clipboard.writeText(text).then(
          () => {
            setDone(true);
            setTimeout(() => setDone(false), 1200);
          },
          () => undefined,
        );
      }}
    />
  );
}

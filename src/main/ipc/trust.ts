// Only the main window's top-level frame may call IPC; same-origin subframes and other windows may not.
export interface SenderLike {
  sender: unknown;
  senderFrame: unknown;
}

export function isTrustedSender(event: SenderLike, mainContents: { mainFrame: unknown } | null): boolean {
  return mainContents !== null && event.sender === mainContents && event.senderFrame === mainContents.mainFrame;
}

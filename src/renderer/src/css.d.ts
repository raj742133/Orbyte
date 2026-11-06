// Side-effect CSS imports are bundled by Vite.
declare module '*.css';
// Vite `?worker` imports: a constructor for a bundled same-origin module worker.
declare module '*?worker' {
  const WorkerCtor: new () => Worker;
  export default WorkerCtor;
}

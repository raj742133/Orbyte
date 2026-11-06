import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { createAppStore } from './store';
import '../styles/tokens.css';
import '../styles/app.css';

const useStore = createAppStore(window.orbyte);
void useStore.getState().load();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App useStore={useStore} />
  </StrictMode>,
);

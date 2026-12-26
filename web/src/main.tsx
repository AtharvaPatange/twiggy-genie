import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { GroupPage } from './components/GroupPage';
import { ToastProvider } from './components/Toasts';
import './styles/base.css';
import './styles/app.css';
import './styles/group.css';

const root = document.getElementById('root');
if (!root) throw new Error('Genie could not start: the page is missing its root element.');

// A group-order link (/g/<code>) opens a public page: no sign-in, no session calls.
// Anything under /g/ goes there, so a mistyped or expired link gets a clear message instead of the sign-in screen.
const path = window.location.pathname;
const groupCode = path.startsWith('/g/') ? path.slice(3).replace(/[^A-Za-z0-9_-]/g, '') || 'invalid' : null;

createRoot(root).render(
  <StrictMode>
    <ToastProvider>{groupCode ? <GroupPage code={groupCode} /> : <App />}</ToastProvider>
  </StrictMode>,
);

import { createRoot } from 'react-dom/client';
import './styles.css';
import { Router } from './router.tsx';
import { UiProvider } from './ui.tsx';
import { CustomerApp } from './App.tsx';
import { AdminApp } from './admin/AdminApp.tsx';

const admin = location.pathname.startsWith('/admin');
createRoot(document.getElementById('root')!).render(
  <Router>
    <UiProvider>{admin ? <AdminApp /> : <CustomerApp />}</UiProvider>
  </Router>,
);

import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { applyStoredTheme } from './state/theme';
import './styles/tokens.css';
import './styles/app.css';
import './styles/brand.css';

applyStoredTheme();

const root = document.getElementById('root');
if (!root) throw new Error('The page is missing its #root element');

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

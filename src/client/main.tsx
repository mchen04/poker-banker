import { createRoot } from 'react-dom/client';
import { App } from './App';
import { prepareColdBoot } from './data';
import './style.css';

window.dispatchEvent(new Event('pb:app-started'));
const root = createRoot(document.getElementById('root')!);
void prepareColdBoot().finally(() => {
  root.render(<App />);
});

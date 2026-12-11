import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import { ErrorBoundary } from './components/ErrorBoundary';
import './index.css';

if (typeof window !== 'undefined') {
  if (import.meta.env.PROD) {
    void import('virtual:pwa-register')
      .then(({ registerSW }) => {
        registerSW({
          immediate: true,
          onOfflineReady() {
            window.dispatchEvent(new CustomEvent('bsdatabase:offline-ready'));
          },
          onRegisterError(error) {
            console.warn('Service worker registration skipped or failed:', error);
          },
        });
      })
      .catch(() => {});
  } else if ('serviceWorker' in navigator) {
    void navigator.serviceWorker
      .getRegistrations()
      .then((registrations) => {
        for (const reg of registrations) {
          const scriptUrl =
            reg.active?.scriptURL || reg.waiting?.scriptURL || reg.installing?.scriptURL || '';
          if (scriptUrl.includes('dev-sw')) {
            void reg.unregister();
          }
        }
      })
      .catch(() => {});
  }
}

createRoot(document.getElementById('root')!).render(
  <ErrorBoundary
    fallbackTitle="Battle Spirits App encountered an error"
    resetLabel="Reload View"
    onReset={() => window.location.reload()}
  >
    <App />
  </ErrorBoundary>
);

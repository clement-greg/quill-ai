import '@lottiefiles/lottie-player';
import { bootstrapApplication } from '@angular/platform-browser';
import { appConfig } from './app/app.config';
import { App } from './app/app';

bootstrapApplication(App, appConfig)
  .catch((err) => console.error(err))
  .finally(hideLoader);

/** Fades out the loading screen that index.html shows while the app loads. */
function hideLoader(): void {
  const loader = document.getElementById('app-loader');
  if (!loader) return;
  loader.classList.add('done');
  setTimeout(() => loader.remove(), 400);
}

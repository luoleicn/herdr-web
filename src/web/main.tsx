import { render } from 'preact';
import { App } from './app';
import { openListOnColdStart } from './cold-start';
import { initLanguage } from './locale';
import { initTheme } from './theme';
import './styles/tokens.css';
import './styles/app.css';
import './styles/skins.css';
import './styles/linear.css';

openListOnColdStart();
initLanguage();
const stopTheme = initTheme();
import.meta.hot?.dispose(stopTheme);
render(<App />, document.getElementById('app')!);

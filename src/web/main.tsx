import { render } from 'preact';
import { App } from './app';
import { initTheme } from './theme';
import './styles/tokens.css';
import './styles/app.css';

const stopTheme = initTheme();
import.meta.hot?.dispose(stopTheme);
render(<App />, document.getElementById('app')!);

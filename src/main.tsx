import { render } from 'preact';
import { App } from './ui/App';
import pandaMark from './ui/assets/panda-mark.png';
import './ui/styles.css';

const icon = document.createElement('link');
icon.rel = 'icon';
icon.type = 'image/png';
icon.href = pandaMark;
document.head.append(icon);

render(<App />, document.getElementById('app')!);

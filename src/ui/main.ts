import { createApp } from 'vue';
import App from './App.vue';
import { initTheme } from './theme';

initTheme(); // до createApp — иначе первый кадр мигает неверной темой
createApp(App).mount('#app');

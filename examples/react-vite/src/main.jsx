import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import './style.css';

function App() {
  const [count, setCount] = useState(0);
  return <main><p>React + Vite</p><h1>Приложение работает</h1>
    <p>Собрано через Railpack. Готово к запуску в Cloud.ru Container Apps.</p>
    <button onClick={() => setCount(count + 1)}>Нажатий: {count}</button>
    <p><a href="/example/nested-route">Проверить вложенный маршрут SPA</a></p>
    <small>API: {import.meta.env.VITE_API_URL || 'не настроен'}</small>
  </main>;
}
createRoot(document.getElementById('root')).render(<App />);

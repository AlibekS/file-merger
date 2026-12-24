import { Component, StrictMode, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import './styles.css'

/** Ошибка отрисовки не должна оставлять пустое окно: показываем её и даём перезапустить интерфейс. */
class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null }
  static getDerivedStateFromError(error: Error) {
    return { error }
  }
  componentDidCatch(error: Error) {
    console.error(error)
  }
  render() {
    if (!this.state.error) return this.props.children
    return (
      <div className="empty" style={{ height: '100vh' }}>
        <h3>Что-то пошло не так</h3>
        <p>{this.state.error.message}</p>
        <button className="btn primary" onClick={() => location.reload()}>
          Перезапустить интерфейс
        </button>
      </div>
    )
  }
}

// До первой отрисовки: от платформы зависят отступы шапки под системные кнопки окна.
document.documentElement.dataset.platform = window.pdf.platform

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>
)

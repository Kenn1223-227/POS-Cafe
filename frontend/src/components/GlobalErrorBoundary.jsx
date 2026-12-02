import React from 'react'

export default class GlobalErrorBoundary extends React.Component {
  constructor(props) {
    super(props)
    this.state = { hasError: false, errorMessage: '' }
  }

  static getDerivedStateFromError(error) {
    return {
      hasError: true,
      errorMessage: error?.message || 'Đã xảy ra lỗi giao diện không mong muốn.',
    }
  }

  componentDidCatch(error, info) {
    if (typeof console !== 'undefined' && typeof console.error === 'function') {
      console.error('[GlobalErrorBoundary]', error, info?.componentStack)
    }
  }

  handleRecover = () => {
    this.setState({ hasError: false, errorMessage: '' })
    if (typeof this.props.onReset === 'function') {
      this.props.onReset()
    }
  }

  render() {
    if (this.state.hasError) {
      return (
        <div
          role="alert"
          className="min-h-screen flex items-center justify-center bg-amber-50 p-6 text-amber-950"
        >
          <div className="max-w-md w-full rounded-2xl border border-amber-200 bg-white p-6 shadow-lg space-y-4">
            <h1 className="text-lg font-bold text-red-700">⚠️ Ứng dụng gặp sự cố hiển thị</h1>
            <p className="text-sm text-gray-700 break-words">{this.state.errorMessage}</p>
            <div className="flex gap-3">
              <button
                type="button"
                onClick={this.handleRecover}
                className="flex-1 rounded-lg bg-amber-600 px-4 py-2 text-sm font-semibold text-white hover:bg-amber-700"
              >
                Thử khôi phục
              </button>
              <button
                type="button"
                onClick={() => window.location.reload()}
                className="flex-1 rounded-lg border border-gray-300 px-4 py-2 text-sm font-semibold text-gray-700 hover:bg-gray-50"
              >
                Tải lại trang
              </button>
            </div>
          </div>
        </div>
      )
    }
    return this.props.children
  }
}

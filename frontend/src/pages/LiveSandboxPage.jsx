import { useState, useRef } from 'react'
import { Link } from 'react-router-dom'
import { formatVND } from '../utils/format'
import { playNewOrderSound, playCashSuccessSound } from '../utils/sound'

const SAMPLE_MENU = [
  { id: 'CF1', name: 'Cà phê Sữa đá', price: 29000, size: 'M', group: 'Cà phê' },
  { id: 'CF2', name: 'Bạc xỉu đá', price: 35000, size: 'M', group: 'Cà phê' },
  { id: 'CF3', name: 'Cà phê Muối', price: 38000, size: 'M', group: 'Cà phê' },
  { id: 'TR1', name: 'Trà Đào Cam Sả', price: 42000, size: 'L', group: 'Trà trái cây' },
  { id: 'TR2', name: 'Matcha Latte', price: 45000, size: 'M', group: 'Matcha' },
  { id: 'TS1', name: 'Trà sữa Trân châu ĐĐ', price: 45000, size: 'L', group: 'Trà sữa' },
]

// [PLG] Interactive Split-Screen Live Sandbox (Không cần đăng ký tài khoản!)
export default function LiveSandboxPage() {
  const [cart, setCart] = useState([])
  const [ice, setIce] = useState('100% Đá')
  const [sugar, setSugar] = useState('70% Đường')
  const [tableName, setTableName] = useState('Mang đi')
  const [kdsOrders, setKdsOrders] = useState([])
  const [completedCount, setCompletedCount] = useState(0)
  const seqRef = useRef(100)

  const addItem = (item) => {
    setCart((prev) => {
      const note = `${ice} • ${sugar}`
      const idx = prev.findIndex((i) => i.id === item.id && i.note === note)
      if (idx > -1) {
        return prev.map((x, k) => (k === idx ? { ...x, qty: x.qty + 1 } : x))
      }
      return [...prev, { ...item, qty: 1, note }]
    })
  }

  const cartTotal = cart.reduce((s, i) => s + i.price * i.qty, 0)

  const sendToBar = () => {
    if (cart.length === 0) return
    seqRef.current += 1
    const orderNo = String(seqRef.current)
    const newTicket = {
      id: `SB-${orderNo}`,
      orderNo,
      tableName,
      items: cart,
      total: cartTotal,
      status: 'ChoPhaChe',
      time: new Date().toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
    }
    setKdsOrders((prev) => [newTicket, ...prev])
    setCart([])
    playNewOrderSound()
  }

  const startTicket = (id) => {
    setKdsOrders((prev) => prev.map((t) => (t.id === id ? { ...t, status: 'DangLam' } : t)))
  }

  const finishTicket = (id) => {
    setKdsOrders((prev) => prev.filter((t) => t.id !== id))
    setCompletedCount((c) => c + 1)
    playCashSuccessSound()
  }

  return (
    <div className="min-h-screen bg-surface-1 text-ink-primary flex flex-col">
      <header className="bg-surface-2 border-b border-border-subtle px-5 py-3 flex flex-wrap items-center justify-between gap-3">
        <div>
          <span className="inline-flex items-center gap-1.5 text-xs font-mono uppercase tracking-wider text-accent">
            <svg className="w-3.5 h-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <line x1="6" x2="10" y1="12" y2="12" />
              <line x1="8" x2="8" y1="10" y2="14" />
              <line x1="15" x2="15.01" y1="13" y2="13" />
              <line x1="18" x2="18.01" y1="11" y2="11" />
              <rect width="20" height="12" x="2" y="6" rx="2" />
            </svg>
            Interactive Live Sandbox — Dùng thử ngay không cần tạo tài khoản
          </span>
          <h1 className="font-display text-lg font-bold text-ink-primary">
            Bấm đơn ở Thu ngân (Trái) → Xem đơn nhảy tức thì sang Quầy Bar KDS (Phải)
          </h1>
        </div>
        <div className="flex items-center gap-2">
          <Link
            to="/onboarding"
            className="btn btn-primary px-4 py-2 text-xs gap-1.5"
          >
            Tạo quán thật của bạn trong 30s (Miễn phí)
          </Link>
          <Link
            to="/login"
            className="min-h-[44px] inline-flex items-center px-3.5 py-2 bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary font-semibold rounded-lg text-xs transition"
          >
            Đăng nhập
          </Link>
        </div>
      </header>

      <main className="flex-1 grid grid-cols-1 lg:grid-cols-2 divide-y lg:divide-y-0 lg:divide-x divide-border-subtle">
        {/* NỬA TRÁI: MÀN HÌNH POS THU NGÂN */}
        <section className="p-5 bg-surface-1 text-ink-primary flex flex-col justify-between space-y-4">
          <div className="space-y-4">
            <div className="flex items-center justify-between">
              <h2 className="font-display text-base font-bold text-ink-primary inline-flex items-center gap-2">
                <svg className="w-4 h-4 text-accent shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <rect width="20" height="14" x="2" y="3" rx="2" />
                  <line x1="8" x2="16" y1="21" y2="21" />
                  <line x1="12" x2="12" y1="17" y2="21" />
                </svg>
                1. Màn hình Thu ngân (POS)
              </h2>
              <div className="flex gap-1.5 text-xs font-semibold">
                {['Mang đi', 'Bàn 01', 'Bàn 02'].map((t) => (
                  <button
                    key={t}
                    onClick={() => setTableName(t)}
                    className={`min-h-[36px] px-3 py-1.5 rounded-lg cursor-pointer transition ${
                      tableName === t ? 'bg-ink-primary text-surface-1' : 'bg-surface-2 border border-border-subtle text-ink-secondary hover:bg-surface-3'
                    }`}
                  >
                    {t}
                  </button>
                ))}
              </div>
            </div>

            <div className="flex flex-wrap gap-2 text-xs">
              {['100% Đá', '50% Đá', 'Không đá'].map((opt) => (
                <button
                  key={opt}
                  onClick={() => setIce(opt)}
                  className={`px-3 py-1.5 rounded-lg font-semibold cursor-pointer transition ${
                    ice === opt ? 'bg-ink-primary text-surface-1' : 'bg-surface-2 border border-border-subtle text-ink-secondary hover:bg-surface-3'
                  }`}
                >
                  {opt}
                </button>
              ))}
              {['100% Đường', '70% Đường', '30% Đường'].map((opt) => (
                <button
                  key={opt}
                  onClick={() => setSugar(opt)}
                  className={`px-3 py-1.5 rounded-lg font-semibold cursor-pointer transition ${
                    sugar === opt ? 'bg-ink-primary text-surface-1' : 'bg-surface-2 border border-border-subtle text-ink-secondary hover:bg-surface-3'
                  }`}
                >
                  {opt}
                </button>
              ))}
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
              {SAMPLE_MENU.map((item) => (
                <button
                  key={item.id}
                  onClick={() => addItem(item)}
                  className="p-3.5 rounded-lg bg-surface-2 border border-border-subtle hover:border-accent text-left transition cursor-pointer active:translate-y-[1px]"
                >
                  <span className="text-[10px] font-mono uppercase text-ink-muted">{item.group}</span>
                  <p className="font-bold text-sm text-ink-primary mt-0.5">{item.name}</p>
                  <p className="font-mono-num text-sm font-bold text-accent mt-2">{formatVND(item.price)}</p>
                </button>
              ))}
            </div>
          </div>

          <div className="bg-surface-2 rounded-lg p-4 border border-border-subtle space-y-3 shadow-sm">
            <div className="flex justify-between items-center text-xs font-bold">
              <span>Giỏ hàng ({tableName})</span>
              {cart.length > 0 && (
                <button onClick={() => setCart([])} className="text-status-danger cursor-pointer">
                  Xóa giỏ
                </button>
              )}
            </div>
            {cart.length === 0 ? (
              <p className="text-xs text-ink-muted text-center py-3">
                Chạm vào bất kỳ món nào phía trên để thêm vào giỏ
              </p>
            ) : (
              <div className="space-y-1.5 max-h-36 overflow-y-auto text-xs">
                {cart.map((c, idx) => (
                  <div key={idx} className="flex justify-between items-center py-1 border-b border-border-subtle">
                    <div>
                      <b>{c.name}</b> ×{c.qty} <span className="text-ink-muted">({c.note})</span>
                    </div>
                    <span className="font-mono-num font-bold">{formatVND(c.price * c.qty)}</span>
                  </div>
                ))}
              </div>
            )}
            <div className="flex items-center justify-between pt-2 border-t border-border-subtle">
              <span className="font-mono-num text-lg font-bold text-accent">{formatVND(cartTotal)}</span>
              <button
                onClick={sendToBar}
                disabled={cart.length === 0}
                className="btn btn-primary min-h-12 px-5 text-sm"
              >
                Thu tiền & Gửi Quầy Bar →
              </button>
            </div>
          </div>
        </section>

        {/* NỬA PHẢI: MÀN HÌNH KDS QUẦY PHA CHẾ */}
        <section data-theme="dark" className="p-5 bg-surface-1 text-ink-primary flex flex-col space-y-4">
          <div className="flex items-center justify-between border-b border-border-subtle pb-3">
            <div>
              <h2 className="font-display text-base font-bold text-ink-primary">2. Màn hình Quầy Pha Chế (KDS Barista)</h2>
              <p className="text-xs text-ink-secondary">
                Đang chờ: <b className="font-mono-num text-accent">{kdsOrders.length} đơn</b> • Đã hoàn tất:{' '}
                <b className="font-mono-num text-status-success">{completedCount} đơn</b>
              </p>
            </div>
            <span className="px-3 py-1 rounded-full bg-surface-2 border border-border-subtle text-status-success text-xs font-mono">
              ● Real-time WebSocket Ready
            </span>
          </div>

          {kdsOrders.length === 0 ? (
            <div className="flex-1 flex flex-col items-center justify-center text-ink-muted text-center space-y-2 py-16">
              <svg className="w-10 h-10 text-ink-muted" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
                <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
              </svg>
              <p className="text-base font-bold text-ink-primary">Đang chờ đơn từ Thu ngân bên trái...</p>
              <p className="text-xs max-w-sm text-ink-secondary">
                Thử chọn 1 ly Cà phê Sữa đá rồi bấm &ldquo;Thu tiền & Gửi Quầy Bar&rdquo; để nghe âm báo Ting-Ting!
              </p>
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 overflow-y-auto">
              {kdsOrders.map((tk) => (
                <div
                  key={tk.id}
                  className={`p-4 rounded-2xl bg-stone-800 border-2 space-y-3 shadow-lg ${
                    tk.status === 'DangLam' ? 'border-sky-400' : 'border-amber-400'
                  }`}
                >
                  <div className="flex justify-between items-center text-xs border-b border-stone-700 pb-2">
                    <span className="font-extrabold text-amber-400 text-sm">
                      #{tk.orderNo} • {tk.tableName}
                    </span>
                    <span className="text-stone-400">{tk.time}</span>
                  </div>
                  <div className="space-y-1.5 text-sm">
                    {tk.items.map((it, idx) => (
                      <div key={idx} className="bg-stone-900 p-2 rounded-xl">
                        <p className="font-bold text-ink-primary">
                          {it.name} ({it.size}) <span className="font-mono-num text-accent font-bold">×{it.qty}</span>
                        </p>
                        <p className="text-[11px] text-ink-secondary italic">{it.note}</p>
                      </div>
                    ))}
                  </div>
                  <div className="flex gap-2">
                    {tk.status !== 'DangLam' && (
                      <button
                        onClick={() => startTicket(tk.id)}
                        className="min-h-[44px] px-3 py-2 bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary rounded-lg text-xs font-semibold cursor-pointer transition"
                      >
                        Nhận làm
                      </button>
                    )}
                    <button
                      onClick={() => finishTicket(tk.id)}
                      className="btn btn-primary flex-1 min-h-[44px] text-xs"
                    >
                      ✓ Trả món xong
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      </main>
    </div>
  )
}

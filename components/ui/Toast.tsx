import React, { useState, useEffect, useCallback } from 'react';
import { Icon } from './Icon';

// Sprint 2 H5 (Sprint 2 quick wins) — Migration framer-motion → CSS keyframes
// Économie : ~80 KB gzip dans le bundle. framer-motion était utilisé UNIQUEMENT
// pour ce composant (1 usage isolé). Les animations sont maintenant dans
// index.css (.animate-toast-in / .animate-toast-out).

interface ToastMessage {
    id: string;
    message: string;
    type: 'success' | 'error' | 'info';
    isExiting?: boolean;
}

const safeRandomId = (): string => {
    if (typeof crypto !== 'undefined' && crypto.randomUUID) {
        return crypto.randomUUID();
    }
    return `${Date.now()}_${Math.random().toString(36).substring(2, 11)}`;
};

const EXIT_ANIMATION_MS = 200;
const TOAST_LIFETIME_MS = 4000;

export const ToastContainer: React.FC = () => {
    const [toasts, setToasts] = useState<ToastMessage[]>([]);

    const removeToast = useCallback((id: string) => {
        // 2-phase remove pour permettre l'animation de sortie : on marque
        // d'abord isExiting=true (CSS animation toast-slide-out joue), puis
        // on retire vraiment de l'array après EXIT_ANIMATION_MS.
        setToasts(prev => prev.map(t => t.id === id ? { ...t, isExiting: true } : t));
        setTimeout(() => {
            setToasts(prev => prev.filter(t => t.id !== id));
        }, EXIT_ANIMATION_MS);
    }, []);

    useEffect(() => {
        const handleToast = (event: CustomEvent<{ message: string; type?: 'success' | 'error' | 'info' }>) => {
            const { message, type = 'info' } = event.detail;
            const id = safeRandomId();
            setToasts(prev => [...prev, { id, message, type }]);

            setTimeout(() => removeToast(id), TOAST_LIFETIME_MS);
        };

        window.addEventListener('app-toast', handleToast as EventListener);
        return () => window.removeEventListener('app-toast', handleToast as EventListener);
    }, [removeToast]);

    return (
        <div
            role="region"
            aria-live="polite"
            aria-atomic="true"
            aria-label="Notifications"
            className="fixed bottom-[calc(76px+env(safe-area-inset-bottom)+0.75rem)] lg:bottom-6 right-4 sm:right-6 z-9999 flex flex-col gap-2 pointer-events-none"
        >
            {toasts.map(toast => (
                <div
                    key={toast.id}
                    role={toast.type === 'error' ? 'alert' : 'status'}
                    data-toast-type={toast.type}
                    className={`${toast.isExiting ? 'animate-toast-out' : 'animate-toast-in'} relative overflow-hidden pointer-events-auto min-w-[260px] max-w-[calc(100vw-2rem)] sm:min-w-[300px] p-4 rounded-xl border shadow-2xl flex items-center gap-3 bg-surfaceHighlight/95 backdrop-blur-xs text-ink-50 ${
                        toast.type === 'success' ? 'border-success-500/60' :
                            toast.type === 'error' ? 'border-danger-500/60' :
                                'border-info-500/60'
                        }`}
                >
                    <Icon
                        name={toast.type === 'success' ? 'check' : toast.type === 'error' ? 'alert' : 'status'}
                        size={18}
                        className={`shrink-0 ${toast.type === 'success' ? 'text-success-400' : toast.type === 'error' ? 'text-danger-400' : 'text-info-400'}`}
                    />
                    <div className="flex-1 text-body font-medium">{toast.message}</div>
                    <button
                        onClick={() => removeToast(toast.id)}
                        aria-label="Fermer la notification"
                        className="touch-target flex items-center justify-center opacity-50 hover:opacity-100 focus-visible:opacity-100 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-white/50 transition-opacity rounded-sm"
                    >
                        <Icon name="close" size={16} />
                    </button>
                    <span aria-hidden="true" className="gf-toast-timer" />
                </div>
            ))}
        </div>
    );
};

export const showToast = (message: string, type: 'success' | 'error' | 'info' = 'info') => {
    window.dispatchEvent(new CustomEvent('app-toast', { detail: { message, type } }));
};

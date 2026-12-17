import React, { useState } from 'react';
import { Download, Share, X, Smartphone } from 'lucide-react';
import { usePWAInstall } from '../hooks/usePWAInstall';

interface PWAInstallButtonProps {
  variant?: 'header' | 'portal';
}

export const PWAInstallButton: React.FC<PWAInstallButtonProps> = ({ variant = 'header' }) => {
  const { isInstallable, isInstalled, isIOS, install } = usePWAInstall();
  const [showIOSGuide, setShowIOSGuide] = useState(false);

  // Already running in installed standalone mode -> hide prompt completely
  if (isInstalled) {
    return null;
  }

  if (isInstallable) {
    if (variant === 'portal') {
      return (
        <button
          type="button"
          onClick={install}
          className="w-full py-2.5 px-4 rounded-xl bg-amber-50 hover:bg-amber-100 border border-amber-300 text-amber-950 text-xs font-bold flex items-center justify-center gap-2 transition-all cursor-pointer"
        >
          <Download className="w-4 h-4 text-amber-700" />
          <span>تثبيت التطبيق على الشاشة الرئيسية (شاشة كاملة)</span>
        </button>
      );
    }

    return (
      <button
        type="button"
        onClick={install}
        className="h-8.5 px-2.5 bg-amber-500/20 hover:bg-amber-500/30 text-amber-300 border border-amber-500/40 rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 cursor-pointer"
        title="تثبيت بوفية العامرية كتطبيق على الموبايل"
      >
        <Download className="w-3.5 h-3.5 shrink-0" />
        <span className="hidden sm:inline">تثبيت</span>
      </button>
    );
  }

  if (isIOS) {
    return (
      <>
        {variant === 'portal' ? (
          <button
            type="button"
            onClick={() => setShowIOSGuide(true)}
            className="w-full py-2.5 px-4 rounded-xl bg-amber-50 hover:bg-amber-100 border border-amber-300 text-amber-950 text-xs font-bold flex items-center justify-center gap-2 transition-all cursor-pointer"
          >
            <Smartphone className="w-4 h-4 text-amber-700" />
            <span>تثبيت التطبيق على الآيفون (بدون شريط متصفح)</span>
          </button>
        ) : (
          <button
            type="button"
            onClick={() => setShowIOSGuide(true)}
            className="h-8.5 px-2.5 bg-amber-500/20 hover:bg-amber-500/30 text-amber-300 border border-amber-500/40 rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 cursor-pointer"
            title="تثبيت التطبيق على iPhone / iPad"
          >
            <Download className="w-3.5 h-3.5 shrink-0" />
            <span className="hidden sm:inline">تثبيت</span>
          </button>
        )}

        {showIOSGuide && (
          <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4"
            onClick={() => setShowIOSGuide(false)}
          >
            <div
              className="w-full max-w-sm rounded-2xl bg-white p-5 shadow-2xl border border-[#e8e2d9] text-[#26201b] space-y-3 text-right"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-center justify-between">
                <h3 className="text-base font-black">تثبيت تطبيق بوفية العامرية</h3>
                <button
                  type="button"
                  onClick={() => setShowIOSGuide(false)}
                  className="p-1 rounded-lg text-[#7d7367] hover:bg-[#f5f1eb] cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
              <ol className="text-xs text-[#4a4237] space-y-2 leading-relaxed list-decimal list-inside">
                <li>
                  اضغط على زر <strong>المشاركة</strong> <Share className="w-3.5 h-3.5 inline text-[#915829]" /> في شريط متصفح Safari.
                </li>
                <li>
                  اختر <strong>إضافة إلى الشاشة الرئيسية (Add to Home Screen)</strong>.
                </li>
                <li>
                  سيفتح التطبيق بعدها بوضع الشاشة الكاملة مباشرة.
                </li>
              </ol>
              <button
                type="button"
                onClick={() => setShowIOSGuide(false)}
                className="w-full py-2.5 rounded-xl bg-[#1e1b18] text-white text-xs font-bold hover:bg-[#2b2520] transition-colors cursor-pointer"
              >
                حسناً
              </button>
            </div>
          </div>
        )}
      </>
    );
  }

  return null;
};

import React, { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { Header } from './components/Header';
import { CafeMenu } from './components/CafeMenu';
import { CartDrawer } from './components/CartDrawer';
import { DebtsDashboard } from './components/DebtsDashboard';
import { OrdersHistory } from './components/OrdersHistory';
import { ReceiptModal } from './components/ReceiptModal';
import { PaymentModal } from './components/PaymentModal';
import { CustomerModal } from './components/CustomerModal';
import { CustomerStatementModal } from './components/CustomerStatementModal';
import { LuckyWheelModal } from './components/LuckyWheelModal';
import { CustomerLoginView } from './components/CustomerLoginView';
import { WelcomeOrderPortal } from './components/WelcomeOrderPortal';
import { CustomerPortalView } from './components/CustomerPortalView';
import { CustomerSettleModal } from './components/CustomerSettleModal';
import { ClosedHoursNotice } from './components/ClosedHoursNotice';
import { ShiftSummaryModal } from './components/ShiftSummaryModal';
import { sounds } from './utils/soundEffects';
import { 
  isWorkingHoursEnforced, 
  isCurrentTimeWithinHours
} from './utils/workingHours';
import { 
  Customer, 
  MenuItem, 
  CartItem, 
  Order, 
  PaymentTransaction,
  PaymentMethod
} from './types';
import { 
  INITIAL_CUSTOMERS, 
  INITIAL_MENU_ITEMS, 
  INITIAL_ORDERS, 
  INITIAL_TRANSACTIONS 
} from './data/initialData';
import { calculateSheetKPIs, formatCurrency } from './utils/formatters';
import { ShoppingCart, Lock, ShieldCheck, KeyRound, X, AlertCircle } from 'lucide-react';
import { 
  initAuth, 
  googleSignIn, 
  logoutGoogle, 
  getAccessToken 
} from './services/googleAuth';
import { 
  createCafeOrdersSpreadsheet, 
  bulkSyncOrdersToGoogleSheet, 
  syncCustomersToGoogleSheet, 
  syncAllEmployeesToEmployeesSheet,
  forceOverwriteEmployeesSheet,
  syncAllEmployeesViaWebhook,
  syncCustomersViaWebhook,
  generateEmployeesTsv,
  generateAccountsTsv,
  verifyGoogleSheet,
  DEFAULT_SPREADSHEET_ID,
  ensureSpreadsheetTabsAndHeaders,
  fetchMenuItemsFromGoogleSheet,
  syncMenuItemsToGoogleSheet,
  fetchEmployeesAndCustomersFromGoogleSheet,
  fetchDebtSyncFromWebhook,
  extractCleanEmployeeName,
  extractEmployeeDigits,
  normalizeArabicName,
  getStoredWebhookUrl,
  MENU_SHEET_NAME,
  EMPLOYEES_SHEET_NAME,
  ACCOUNTS_SHEET_NAME,
  deduplicateCustomers,
  mergeCustomersFromSheet,
  appendNewCustomerViaWebhook,
  DebtSyncResult
} from './services/googleSheets';
import { 
  initBackgroundSyncQueueWorker, 
  enqueueOrderForSync, 
  enqueueCustomersDebtSync,
  enqueueNewCustomerSync,
  enqueueNewEmployeeSync,
  flushSyncQueue,
  sendOrderDirectlyToGoogleSheets,
  purgeStuckOldOrdersFromQueue,
  clearOutboxQueue,
  onOrderSynced,
  getSyncedOrderIds
} from './services/syncQueue';
import { normalizeDigits, isCorrectAdminPin, resetFailedPinAttempts } from './utils/security';

function deduplicateOrderList(orderList: Order[]): Order[] {
  const seenIds = new Set<string>();
  return (orderList || []).filter(o => {
    if (!o || !o.id) return false;
    if (seenIds.has(o.id)) return false;
    seenIds.add(o.id);
    return true;
  });
}

export default function App() {
  // Load persisted data and ALWAYS merge with INITIAL_CUSTOMERS (so mobile browsers never get stuck with old cache)
  const [customers, setCustomers] = useState<Customer[]>(() => {
    try {
      const saved = localStorage.getItem('cafe_customers_data');
      let baseList = INITIAL_CUSTOMERS;
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed) && parsed.length > 0) {
          baseList = mergeCustomersFromSheet(parsed, INITIAL_CUSTOMERS);
        }
      }
      // Guarantee currently logged-in customer is present from frame 1 so page refresh never drops session
      const activeObjRaw = localStorage.getItem('cafe_active_customer_obj') || sessionStorage.getItem('cafe_active_customer_obj');
      if (activeObjRaw) {
        const activeCust = JSON.parse(activeObjRaw);
        if (activeCust && activeCust.id && !baseList.some(c => c.id === activeCust.id || (activeCust.code && c.code === activeCust.code))) {
          baseList = [activeCust, ...baseList];
        }
      }
      return baseList;
    } catch {}
    return INITIAL_CUSTOMERS;
  });

  const [orders, setOrders] = useState<Order[]>(() => {
    const saved = localStorage.getItem('cafe_orders_data_v2');
    if (!saved) return INITIAL_ORDERS;
    try {
      const parsed = JSON.parse(saved);
      if (Array.isArray(parsed)) {
        const seen = new Set<string>();
        return parsed.filter(o => {
          if (!o?.id || o.id.startsWith('ORD-DEBT-') || seen.has(o.id)) return false;
          seen.add(o.id);
          return true;
        });
      }
    } catch {}
    return INITIAL_ORDERS;
  });

  const [menuItems, setMenuItems] = useState<MenuItem[]>(() => {
    // Menu strictly contains only official buffet items.
    // Hot drinks (شاي حليب، قهوة، نسكافيه، قهوة حليب، ينسون) are strictly exclusive to the Lucky Wheel only.
    const saved = localStorage.getItem('cafe_menu_data_v6');
    let baseList = INITIAL_MENU_ITEMS;
    if (saved) {
      try {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed) && parsed.length > 0) {
          const wheelExclusiveNames = ['شاى حليب', 'قهوة', 'نسكافية', 'قهوة حليب', 'ينسون'];
          const existingNames = new Set(parsed.map(p => p.name.trim()));
          const missing = INITIAL_MENU_ITEMS.filter(it => !existingNames.has(it.name.trim()) && !wheelExclusiveNames.includes(it.name.trim()));
          baseList = [...parsed.filter(p => !wheelExclusiveNames.includes(p.name)), ...missing];
        }
      } catch {}
    }
    // Clean old outdated storage versions
    localStorage.removeItem('cafe_menu_data_v5');
    localStorage.removeItem('cafe_menu_data_v4');
    localStorage.removeItem('cafe_menu_data_v3');
    localStorage.removeItem('cafe_menu_data_v2');
    localStorage.removeItem('cafe_menu_data_v1');
    localStorage.setItem('cafe_menu_data_v6', JSON.stringify(baseList));
    return baseList;
  });

  const [transactions, setTransactions] = useState<PaymentTransaction[]>(() => {
    const saved = localStorage.getItem('cafe_txns_data');
    return saved ? JSON.parse(saved) : INITIAL_TRANSACTIONS;
  });

  // Active Customer Session (Multi-tier session persistence for seamless page reload)
  const [activeCustomerId, setActiveCustomerId] = useState<string | null>(() => {
    try {
      return localStorage.getItem('cafe_active_customer_id') || sessionStorage.getItem('cafe_active_customer_id') || null;
    } catch {
      return null;
    }
  });

  const [activeCustomerCode, setActiveCustomerCode] = useState<string | null>(() => {
    try {
      return localStorage.getItem('cafe_active_customer_code') || sessionStorage.getItem('cafe_active_customer_code') || null;
    } catch {
      return null;
    }
  });

  const [persistedCustomerObj, setPersistedCustomerObj] = useState<Customer | null>(() => {
    try {
      const raw = localStorage.getItem('cafe_active_customer_obj') || sessionStorage.getItem('cafe_active_customer_obj');
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && (parsed.id || parsed.code || parsed.name)) {
          return parsed as Customer;
        }
      }
    } catch {}
    return null;
  });

  // Admin / Cashier Mode Session Persistence
  const [isAdminMode, setIsAdminMode] = useState<boolean>(() => {
    try {
      if (typeof window !== 'undefined') {
        const params = new URLSearchParams(window.location.search);
        if (params.get('mode') === 'admin' || params.get('admin') === 'true') {
          return true;
        }
      }
      return localStorage.getItem('cafe_is_admin_mode') === 'true' || sessionStorage.getItem('cafe_is_admin_mode') === 'true';
    } catch {
      return false;
    }
  });

  const [isCustomerSettleOpen, setIsCustomerSettleOpen] = useState(false);

  // Selected target customer when Admin clicks "طلب جديد لهذا العميل" from DebtsDashboard
  const [adminOrderCustomer, setAdminOrderCustomer] = useState<Customer | null>(null);

  const resolvedAdminOrderCustomer = useMemo<Customer | null>(() => {
    if (!isAdminMode || !adminOrderCustomer) return null;
    return (
      customers.find(
        c =>
          c.id === adminOrderCustomer.id ||
          (adminOrderCustomer.code && c.code === adminOrderCustomer.code)
      ) || adminOrderCustomer
    );
  }, [isAdminMode, adminOrderCustomer, customers]);

  // Synchronize admin mode across page reloads
  useEffect(() => {
    try {
      if (isAdminMode) {
        localStorage.setItem('cafe_is_admin_mode', 'true');
        sessionStorage.setItem('cafe_is_admin_mode', 'true');
      } else {
        localStorage.removeItem('cafe_is_admin_mode');
        sessionStorage.removeItem('cafe_is_admin_mode');
        setAdminOrderCustomer(null);
      }
    } catch {}
  }, [isAdminMode]);

  // Computed Active Customer (matched strictly by employee code, exact ID, or persistent session cache)
  const activeCustomer = useMemo<Customer | null>(() => {
    if (!activeCustomerId && !activeCustomerCode && !persistedCustomerObj) return null;

    const strActiveId = String(activeCustomerId || '').trim();
    const strActiveCode = String(activeCustomerCode || '').trim();
    const targetDigits = (strActiveCode ? extractEmployeeDigits(strActiveCode) : null) || 
                         (strActiveId ? extractEmployeeDigits(strActiveId) : null) ||
                         (persistedCustomerObj ? (extractEmployeeDigits(persistedCustomerObj.code) || extractEmployeeDigits(persistedCustomerObj.name)) : null);

    const matcher = (c: Customer) => {
      if (!c) return false;
      const strCId = String(c.id ?? '').trim();
      const strCCode = String(c.code ?? '').trim();
      const cDigits = extractEmployeeDigits(strCCode) || extractEmployeeDigits(c.name);

      // 1. Direct ID match
      if (strActiveId && strCId && strCId === strActiveId) return true;

      // 2. Direct Code match
      if (strActiveCode && strCCode && strCCode === strActiveCode) return true;
      if (strActiveId && strCCode && (strCCode === strActiveId || ("CUST-" + strCCode) === strActiveId)) return true;

      // 3. Guest match
      if ((strActiveId.startsWith('CUST-GUEST') || strActiveId === 'GUEST') && (c.id === strActiveId || c.code === 'GUEST')) {
        return true;
      }

      // 4. Match by employee badge digits (e.g. 13827, 13088, 11803)
      if (targetDigits && cDigits && targetDigits !== '1000' && cDigits !== '1000') {
        if (cDigits === targetDigits) return true;
        const strippedC = cDigits.replace(/^0+/, '') || '0';
        const strippedTarget = targetDigits.replace(/^0+/, '') || '0';
        if (strippedC === strippedTarget) return true;
      }

      // 5. Match by exact normalized Arabic name (fail-safe for customer records)
      if (persistedCustomerObj?.name && c.name) {
        const normC = normalizeArabicName(extractCleanEmployeeName(c.name));
        const normPersisted = normalizeArabicName(extractCleanEmployeeName(persistedCustomerObj.name));
        if (normC && normPersisted && normC.length >= 6 && normC === normPersisted) {
          return true;
        }
      }

      return false;
    };

    const foundInState = customers.find(matcher);
    if (foundInState) return foundInState;

    const foundInInitial = INITIAL_CUSTOMERS.find(matcher);
    if (foundInInitial) return foundInInitial;

    // Fallback: If customers array hasn't finished merging or employee was verified, return the persisted snapshot!
    if (persistedCustomerObj) {
      return persistedCustomerObj;
    }

    return null;
  }, [customers, activeCustomerId, activeCustomerCode, persistedCustomerObj]);

  // Synchronize persistent storage whenever activeCustomer is updated or refreshed from Google Sheet
  useEffect(() => {
    if (activeCustomer) {
      try {
        localStorage.setItem('cafe_active_customer_id', activeCustomer.id);
        sessionStorage.setItem('cafe_active_customer_id', activeCustomer.id);
        if (activeCustomer.code) {
          localStorage.setItem('cafe_active_customer_code', activeCustomer.code);
          sessionStorage.setItem('cafe_active_customer_code', activeCustomer.code);
        }
        localStorage.setItem('cafe_active_customer_obj', JSON.stringify(activeCustomer));
        sessionStorage.setItem('cafe_active_customer_obj', JSON.stringify(activeCustomer));
      } catch {}
    }
  }, [activeCustomer]);

  // Only employees who log in with their code get access to the Fortune Wheel
  const isEmployee = useMemo(() => {
    return activeCustomer?.category === 'موظف';
  }, [activeCustomer]);

  // UI Navigation & Cart State with tab persistence across reloads
  const [activeTab, setActiveTab] = useState<'menu' | 'debts' | 'orders'>(() => {
    try {
      const savedTab = localStorage.getItem('cafe_active_tab');
      if (savedTab === 'menu' || savedTab === 'debts' || savedTab === 'orders') {
        return savedTab;
      }
    } catch {}
    return 'menu';
  });

  useEffect(() => {
    try {
      localStorage.setItem('cafe_active_tab', activeTab);
    } catch {}
  }, [activeTab]);
  const [cart, setCart] = useState<CartItem[]>([]);
  const [isCartOpen, setIsCartOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');

  // Modals
  const [receiptOrder, setReceiptOrder] = useState<Order | null>(null);
  const [isPaymentModalOpen, setIsPaymentModalOpen] = useState(false);
  const [paymentTargetCustomer, setPaymentTargetCustomer] = useState<Customer | null>(null);
  const [isAddCustomerModalOpen, setIsAddCustomerModalOpen] = useState(false);
  const [statementCustomer, setStatementCustomer] = useState<Customer | null>(null);
  const [isLuckyWheelOpen, setIsLuckyWheelOpen] = useState(false);
  const [isShiftSummaryOpen, setIsShiftSummaryOpen] = useState(false);
  const [isAdminPinModalOpen, setIsAdminPinModalOpen] = useState(false);
  const [adminPinInput, setAdminPinInput] = useState('');
  const [adminPinError, setAdminPinError] = useState('');
  const [orderSyncStatus, setOrderSyncStatus] = useState<Record<string, 'syncing' | 'synced' | 'failed'>>({});

  const handleRetrySyncOrder = (order: Order) => {
    let cust = order.customerId ? (customers.find(c => c.id === order.customerId) || INITIAL_CUSTOMERS.find(c => c.id === order.customerId)) : null;
    if (!cust && order.customerName) {
      cust = customers.find(c => c.name === order.customerName) || INITIAL_CUSTOMERS.find(c => c.name === order.customerName) || null;
    }
    setOrderSyncStatus(prev => ({ ...prev, [order.id]: 'syncing' }));
    sendOrderDirectlyToGoogleSheets(order, cust, googleAccessToken, activeSpreadsheetId)
      .then(ok => {
        setOrderSyncStatus(prev => ({ ...prev, [order.id]: ok ? 'synced' : 'failed' }));
      })
      .catch(() => {
        setOrderSyncStatus(prev => ({ ...prev, [order.id]: 'failed' }));
      });
  };

  const handleOpenAdminPrompt = () => {
    setAdminPinInput('');
    setAdminPinError('');
    setIsAdminPinModalOpen(true);
  };

  const handleAdminPinSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const clean = normalizeDigits(adminPinInput);
    if (isCorrectAdminPin(clean)) {
      resetFailedPinAttempts();
      setIsAdminMode(true);
      setActiveCustomerId(null);
      setIsAdminPinModalOpen(false);
      setAdminPinInput('');
      setAdminPinError('');
      setActiveTab('debts');
    } else {
      setAdminPinError('رمز PIN غير صحيح. يرجى إدخال رمز الكاشير الصحيح (11803).');
    }
  };

  // URL query parameter detection: e.g. ?mode=admin or ?admin=true
  useEffect(() => {
    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);
      if (params.get('mode') === 'admin' || params.get('admin') === 'true') {
        setIsAdminMode(true);
        setActiveCustomerId(null);
        setActiveTab('debts');
      }
    }
  }, []);

  // Google Sheets Integration State
  const [googleUser, setGoogleUser] = useState<any>(null);
  const [googleAccessToken, setGoogleAccessToken] = useState<string | null>(null);
  const [activeSpreadsheetId, setActiveSpreadsheetId] = useState<string | null>(() => {
    return localStorage.getItem('cafe_spreadsheet_id') || DEFAULT_SPREADSHEET_ID;
  });
  const [activeSpreadsheetTitle, setActiveSpreadsheetTitle] = useState<string | null>(() => {
    return localStorage.getItem('cafe_spreadsheet_title') || 'شيت بوفيه وكاشير الإدارة (الرسمي)';
  });
  const [isAutoSyncEnabled, setIsAutoSyncEnabled] = useState<boolean>(() => {
    const saved = localStorage.getItem('cafe_auto_sync_enabled');
    return saved !== null ? saved === 'true' : true;
  });

  // Periodic live check for working hours to immediately close the cafeteria when 3:30 PM arrives
  const [, setWorkingHoursTick] = useState<number>(Date.now());
  useEffect(() => {
    const timer = setInterval(() => {
      setWorkingHoursTick(Date.now());
    }, 15000);
    return () => clearInterval(timer);
  }, []);

  // When outside working hours, automatically close cart drawer if not in admin mode
  useEffect(() => {
    if (!isAdminMode && !isCurrentTimeWithinHours()) {
      setIsCartOpen(false);
    }
  }, [isAdminMode]);

  // Startup: clean any legacy duplicate orders permanently from localStorage & state
  useEffect(() => {
    setOrders(prev => {
      const clean = deduplicateOrderList(prev);
      try {
        localStorage.setItem('cafe_orders_data_v2', JSON.stringify(clean));
      } catch {}
      return clean;
    });
  }, []);

  // Google Auth Listener
  useEffect(() => {
    const unsubscribe = initAuth(
      (user, token) => {
        setGoogleUser(user);
        setGoogleAccessToken(token);
      },
      () => {
        setGoogleUser(null);
        setGoogleAccessToken(null);
      }
    );
    // Silent token check on boot
    getAccessToken().then(token => {
      if (token) {
        setGoogleAccessToken(token);
      }
    }).catch(() => {});

    // Trigger resilient sync queue flush on startup to guarantee any offline mobile orders are sent
    flushSyncQueue().catch(() => {});

    // Initialize background sync queue worker for online event
    const stopQueueWorker = initBackgroundSyncQueueWorker();
    const stopOrderSyncListener = onOrderSynced((syncedOrderId) => {
      setOrderSyncStatus(prev => ({ ...prev, [syncedOrderId]: 'synced' }));
    });

    return () => {
      unsubscribe();
      if (stopQueueWorker) stopQueueWorker();
      stopOrderSyncListener();
    };
  }, []);

  // Save spreadsheet id & title
  useEffect(() => {
    if (activeSpreadsheetId) {
      localStorage.setItem('cafe_spreadsheet_id', activeSpreadsheetId);
    } else {
      localStorage.removeItem('cafe_spreadsheet_id');
    }
  }, [activeSpreadsheetId]);

  useEffect(() => {
    if (activeSpreadsheetTitle) {
      localStorage.setItem('cafe_spreadsheet_title', activeSpreadsheetTitle);
    } else {
      localStorage.removeItem('cafe_spreadsheet_title');
    }
  }, [activeSpreadsheetTitle]);

  useEffect(() => {
    localStorage.setItem('cafe_auto_sync_enabled', String(isAutoSyncEnabled));
  }, [isAutoSyncEnabled]);

  const isPreparingSheetRef = useRef(false);
  const registeredEmployeesRef = useRef<Set<string>>(new Set());
  const recentOrdersRef = useRef<{ orderId: string; customerKey: string; itemsKey: string; timestamp: number }[]>([]);

  // Automated background sync for Google Sheets (runs on load, every 15s, and on window focus)
  useEffect(() => {
    let isCancelled = false;

    const prepareSheetOnce = async () => {
      if (isCancelled || isPreparingSheetRef.current) return;
      const token = googleAccessToken || await getAccessToken();
      const sheetId = activeSpreadsheetId || DEFAULT_SPREADSHEET_ID;
      if (!token || !sheetId) return;

      isPreparingSheetRef.current = true;
      try {
        if (!googleAccessToken) {
          setGoogleAccessToken(token);
        }
        await ensureSpreadsheetTabsAndHeaders(token, sheetId).catch(() => {});
      } catch (err) {
        console.warn('Background sheet prep notice:', err);
      } finally {
        isPreparingSheetRef.current = false;
      }
    };

    prepareSheetOnce();

    return () => {
      isCancelled = true;
    };
  }, [googleAccessToken, activeSpreadsheetId]);

  const [isGoogleConnecting, setIsGoogleConnecting] = useState(false);

  // Menu items background sync state
  const [isMenuSyncing, setIsMenuSyncing] = useState<boolean>(false);
  const [lastMenuSyncTime, setLastMenuSyncTime] = useState<string | null>(() => {
    return localStorage.getItem('cafe_last_menu_sync_time') || null;
  });

  const handleSyncMenuFromSheet = useCallback(async (): Promise<boolean> => {
    const spreadsheetId = activeSpreadsheetId || DEFAULT_SPREADSHEET_ID;
    if (!spreadsheetId) return false;

    setIsMenuSyncing(true);
    try {
      const res = await fetchMenuItemsFromGoogleSheet(googleAccessToken, spreadsheetId);
      if (res.success && res.items.length > 0) {
        setMenuItems(res.items);
        localStorage.setItem('cafe_menu_data_v6', JSON.stringify(res.items));
        const nowStr = new Date().toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' });
        setLastMenuSyncTime(nowStr);
        localStorage.setItem('cafe_last_menu_sync_time', nowStr);
        return true;
      }
      return false;
    } catch {
      return false;
    } finally {
      setIsMenuSyncing(false);
    }
  }, [activeSpreadsheetId, googleAccessToken]);

  // Synchronize payment checkmarks from Google Sheet (Column J: تم السداد)
  const handleSyncPaidOrdersAndDebts = useCallback(async (): Promise<boolean> => {
    const webhookUrl = getStoredWebhookUrl();
    if (!webhookUrl) return false;

    try {
      const res = await fetchDebtSyncFromWebhook(webhookUrl);
      if (res.success) {
        // 1. Mark paid orders in state
        const zeroDebtCustomerNames = new Set<string>();
        for (const [key, debtVal] of Object.entries(res.customerDebts)) {
          if (debtVal === 0) {
            zeroDebtCustomerNames.add(normalizeArabicName(extractCleanEmployeeName(key)));
          }
        }

        const paidSet = new Set(res.paidOrderIds.map(id => id.trim().toLowerCase()));

        // 1. Mark paid orders in state synchronously
        let currentOrdersList: Order[] = deduplicateOrderList(orders);
        try {
          const raw = localStorage.getItem('cafe_orders_data_v2');
          if (raw) {
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed) && parsed.length > 0) {
              currentOrdersList = deduplicateOrderList(parsed);
            }
          }
        } catch {}

        let hasOrderChanges = false;
        const nextOrders = currentOrdersList.map(order => {
          const oId = (order.id || '').toLowerCase();
          const oNum = `ord-${order.orderNumber}`.toLowerCase();
          const numOnly = String(order.orderNumber).replace(/\D/g, '');

          // An order is paid if its order ID has a checkmark [✓] in Column J in Google Sheets
          const isOrderPaid = paidSet.has(oId) || paidSet.has(oNum) || (numOnly && paidSet.has(`ord-${numOnly}`));

          // If a pending/credit order is marked paid [✓] in Column J in Google Sheets:
          if (isOrderPaid && order.remainingAmount > 0) {
            hasOrderChanges = true;
            return {
              ...order,
              paidAmount: order.totalAmount,
              remainingAmount: 0,
            };
          }

          // Important: NEVER convert an already-paid cash/instapay/vodafone order into debt!
          return order;
        });

        if (hasOrderChanges) {
          setOrders(nextOrders);
          try {
            localStorage.setItem('cafe_orders_data_v2', JSON.stringify(nextOrders));
          } catch {}
        }

        // 2. Update customer list & remaining debt based on Google Sheet & updated orders
        setCustomers(prevCustomers => {
          let baseList = [...prevCustomers];
          if (res.customers && res.customers.length > 0) {
            baseList = mergeCustomersFromSheet(prevCustomers, res.customers);
          }
          if (!baseList.some(c => c.code === '1000' || c.name.includes('ضيوف'))) {
            baseList.unshift(INITIAL_CUSTOMERS[0]);
          }

          let hasCustomerChanges = baseList.length !== prevCustomers.length;
          const matchedDebtKeys = new Set<string>();

          const nextCustomers = baseList.map(cust => {
            const cleanCustName = extractCleanEmployeeName(cust.name);
            const normCustName = normalizeArabicName(cleanCustName);
            const custCode = cust.code ? String(cust.code).trim() : "";
            const custDigits = extractEmployeeDigits(cust.code) || extractEmployeeDigits(cust.name);

            // Priority 1: Match debt from res.customerDebts (Strict matching by badge code or exact normalized name)
            let totalMatchedDebtFromKey = 0;
            let foundDebtKeyMatch = false;
            let bestMatchDebt = 0;

            for (const [key, debtVal] of Object.entries(res.customerDebts)) {
              const val = Number(debtVal) || 0;
              if (val <= 0) continue;

              const keyDigits = extractEmployeeDigits(key);
              let isMatch = false;

              // 1. If both records have employee codes, compare strictly by employee code!
              if (custDigits && keyDigits) {
                const strippedCust = custDigits.replace(/^0+/, '') || '0';
                const strippedKey = keyDigits.replace(/^0+/, '') || '0';
                if (custDigits === keyDigits || strippedCust === strippedKey) {
                  isMatch = true;
                }
              } else if (!keyDigits && !custDigits) {
                // 2. Strict exact normalized name match (without code suffix)
                const cleanKey = extractCleanEmployeeName(key);
                const normKey = normalizeArabicName(cleanKey);
                const spacelessCust = normCustName.replace(/\s+/g, '');
                const spacelessKey = normKey.replace(/\s+/g, '');
                if (normKey && normCustName && (normKey === normCustName || spacelessKey === spacelessCust)) {
                  isMatch = true;
                }
              } else if (!keyDigits && custDigits) {
                // 3. Customer has code, but sheet key has only name (e.g. "نادر محمدالسيد")
                const cleanKey = extractCleanEmployeeName(key);
                const normKey = normalizeArabicName(cleanKey);
                const spacelessCust = normCustName.replace(/\s+/g, '');
                const spacelessKey = normKey.replace(/\s+/g, '');
                if (normKey && normCustName && (normKey === normCustName || spacelessKey === spacelessCust)) {
                  isMatch = true;
                }
              }

              if (isMatch) {
                foundDebtKeyMatch = true;
                matchedDebtKeys.add(key);
                // Instead of blindly summing duplicates of the same debt under different key variations,
                // pick the authoritative latest value
                bestMatchDebt = Math.max(bestMatchDebt, val);
              }
            }

            if (foundDebtKeyMatch) {
              totalMatchedDebtFromKey = bestMatchDebt;
            }

            // Sheet match from customers tab (strictly by code or full name)
            const sheetMatch = res.customers?.find(sc => {
              const scDigits = extractEmployeeDigits(sc.code) || extractEmployeeDigits(sc.name);
              if (custDigits && scDigits) {
                const strippedCust = custDigits.replace(/^0+/, '') || '0';
                const strippedSc = scDigits.replace(/^0+/, '') || '0';
                return custDigits === scDigits || strippedCust === strippedSc;
              }
              return (normCustName && normalizeArabicName(extractCleanEmployeeName(sc.name)) === normCustName);
            });

            // Local orders placed in current active session belonging to this customer
            const myOrders = nextOrders.filter((o: Order) => {
              if (o.customerId === cust.id) return true;
              if (custCode && o.customerName?.includes(custCode)) return true;
              const oDigits = extractEmployeeDigits(o.customerName);
              if (custDigits && oDigits) {
                const strippedCust = custDigits.replace(/^0+/, '') || '0';
                const strippedO = oDigits.replace(/^0+/, '') || '0';
                return custDigits === oDigits || strippedCust === strippedO;
              }
              return (normCustName && normalizeArabicName(extractCleanEmployeeName(o.customerName)) === normCustName);
            });
            const liveOrdersRemainingDebt = myOrders.reduce((sum: number, o: Order) => sum + (o.remainingAmount || 0), 0);

            // Determine authoritative debt:
            // Synchronized strictly from official sheet ledger (أرصدة ومديونيات العملاء)
            let newDebt = 0;
            if (sheetMatch && sheetMatch.remainingDebt !== undefined) {
              newDebt = Math.max(0, Number(sheetMatch.remainingDebt) || 0);
            } else if (foundDebtKeyMatch) {
              newDebt = totalMatchedDebtFromKey;
            } else {
              newDebt = 0;
            }

            let baseTotalOrders = sheetMatch?.totalOrders !== undefined && sheetMatch.totalOrders > 0
              ? sheetMatch.totalOrders 
              : Math.max(cust.totalOrders || 0, newDebt + (cust.totalPaid || 0));
            let baseTotalPaid = sheetMatch?.totalPaid !== undefined && sheetMatch.totalPaid > 0
              ? sheetMatch.totalPaid 
              : Math.max(0, baseTotalOrders - newDebt);

            if (newDebt === 0) {
              // Clear any pending orders for settled customers
              if (liveOrdersRemainingDebt > 0) {
                myOrders.forEach(o => {
                  if (o.remainingAmount > 0) {
                    o.remainingAmount = 0;
                    o.paidAmount = o.totalAmount;
                    hasOrderChanges = true;
                  }
                });
              }
            }

            const newStatus: 'مدين' | 'مسدد بالكامل' = newDebt > 0 ? 'مدين' : 'مسدد بالكامل';

            if (cust.remainingDebt !== newDebt || cust.totalPaid !== baseTotalPaid || cust.totalOrders !== baseTotalOrders || cust.status !== newStatus) {
              hasCustomerChanges = true;
              return {
                ...cust,
                totalOrders: baseTotalOrders,
                remainingDebt: newDebt,
                totalPaid: baseTotalPaid,
                status: newStatus,
              };
            }
            return cust;
          });

          // Register any debtor from res.customerDebts not yet present in nextCustomers
          for (const [key, debtVal] of Object.entries(res.customerDebts)) {
            const val = Number(debtVal) || 0;
            if (val > 0 && !matchedDebtKeys.has(key)) {
              const kDigits = extractEmployeeDigits(key) || '';
              const newCust: Customer = {
                id: `CUST-${kDigits || Date.now()}`,
                code: kDigits || 'EMP',
                name: key,
                category: 'موظف',
                remainingDebt: val,
                totalOrders: val,
                totalPaid: 0,
                creditLimit: 500,
                status: 'مدين',
                department: 'عام',
                lastActivity: new Date().toISOString(),
              };
              nextCustomers.push(newCust);
              matchedDebtKeys.add(key);
              hasCustomerChanges = true;
            }
          }

          if (hasOrderChanges) {
            const seenIds = new Set<string>();
            const dedupedOrders = nextOrders.filter(o => {
              if (!o?.id || o.id.startsWith('ORD-DEBT-') || seenIds.has(o.id)) return false;
              seenIds.add(o.id);
              return true;
            });
            setOrders(dedupedOrders);
            try {
              localStorage.setItem('cafe_orders_data_v2', JSON.stringify(dedupedOrders));
            } catch {}
          }

          if (hasCustomerChanges) {
            try {
              localStorage.setItem('cafe_customers_data', JSON.stringify(nextCustomers));
            } catch {}
          }
          return nextCustomers;
        });

        // 3. Update menu items & live availability from Google Sheet
        if (res.menuItems && res.menuItems.length > 0) {
          setMenuItems(prev => {
            // Map sheet items by clean name and code
            const sheetItemsMap = new Map<string, any>();
            res.menuItems!.forEach(s => {
              if (s.code) {
                const c = String(s.code).trim().toLowerCase();
                sheetItemsMap.set(c, s);
                const digits = c.replace(/\D/g, '');
                if (digits) sheetItemsMap.set(digits, s);
              }
              if (s.name) {
                sheetItemsMap.set(String(s.name).trim().toLowerCase(), s);
                sheetItemsMap.set(normalizeArabicName(s.name), s);
              }
            });

            // Update existing items availability & price
            let hasChanges = false;
            const updated = prev.map(existing => {
              const codeDigits = (existing.code || '').replace(/\D/g, '');
              const matched = (existing.code && sheetItemsMap.get(String(existing.code).trim().toLowerCase())) ||
                              (codeDigits && sheetItemsMap.get(codeDigits)) ||
                              sheetItemsMap.get(String(existing.name).trim().toLowerCase()) ||
                              sheetItemsMap.get(normalizeArabicName(existing.name));
              if (matched) {
                // Determine availability: checks false, 'غير متاح', 'غير متوفر', 'لا', etc.
                const statusStr = String(matched.status || matched.availability || '').trim().toLowerCase();
                const isExplicitlyUnavailable = matched.available === false || 
                  statusStr.includes('غير') || 
                  statusStr === 'لا' || 
                  statusStr === 'false' || 
                  statusStr === '0' ||
                  statusStr.includes('نفد');
                const nextAvailable = !isExplicitlyUnavailable;

                if (existing.available !== nextAvailable || (matched.price && existing.price !== matched.price)) {
                  hasChanges = true;
                  return {
                    ...existing,
                    available: nextAvailable,
                    price: Number(matched.price) || existing.price,
                  };
                }
              }
              return existing;
            });

            // Also append any new items from sheet
            const existingNames = new Set(prev.map(p => normalizeArabicName(p.name)));
            const newOnes = res.menuItems!.filter(m => !existingNames.has(normalizeArabicName(m.name)));
            if (newOnes.length > 0) {
              hasChanges = true;
            }
            const result = hasChanges ? [...updated, ...newOnes] : prev;
            if (hasChanges) {
              try {
                localStorage.setItem('cafe_menu_data_v6', JSON.stringify(result));
              } catch {}
            }
            return result;
          });
        }

        // 4. Update and merge customers from Google Sheet (Google Sheet is authoritative)
        if (res.customers && res.customers.length > 0) {
          setCustomers(prev => {
            const merged = mergeCustomersFromSheet(prev, res.customers!);
            try {
              localStorage.setItem('cafe_customers_data', JSON.stringify(merged));
            } catch {}
            return merged;
          });
        }

        return true;
      }
      return false;
    } catch {
      return false;
    }
  }, []);

  // Automated live polling for payment checkmarks (Column J: تم السداد) - throttled to protect Google Sheets performance
  useEffect(() => {
    let lastRecheckAt = Date.now();
    handleSyncPaidOrdersAndDebts().catch(() => {});
    const interval = setInterval(() => {
      if (document.visibilityState === 'visible') {
        lastRecheckAt = Date.now();
        handleSyncPaidOrdersAndDebts().catch(() => {});
      }
    }, 60000);

    const onRecheck = () => {
      if (document.visibilityState === 'visible' && Date.now() - lastRecheckAt > 30000) {
        lastRecheckAt = Date.now();
        handleSyncPaidOrdersAndDebts().catch(() => {});
      }
    };
    window.addEventListener('focus', onRecheck);
    document.addEventListener('visibilitychange', onRecheck);

    return () => {
      clearInterval(interval);
      window.removeEventListener('focus', onRecheck);
      document.removeEventListener('visibilitychange', onRecheck);
    };
  }, [handleSyncPaidOrdersAndDebts]);

  // Synchronize registered employees & accounts from Google Sheet
  const handleSyncEmployeesFromSheet = useCallback(async (): Promise<boolean> => {
    const spreadsheetId = activeSpreadsheetId || DEFAULT_SPREADSHEET_ID;
    if (!spreadsheetId) return false;

    try {
      const res = await fetchEmployeesAndCustomersFromGoogleSheet(googleAccessToken, spreadsheetId);
      if (res.success && res.customers.length > 0) {
        setCustomers(prev => {
          const merged = mergeCustomersFromSheet(prev, res.customers);
          localStorage.setItem('cafe_customers_data', JSON.stringify(merged));
          return merged;
        });
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }, [activeSpreadsheetId, googleAccessToken]);

  // Verify an entered employee code against the Google Sheet cloud
  const handleVerifyEmployeeCloud = useCallback(async (cleanCode: string): Promise<Customer | null> => {
    const inputDigits = cleanCode.replace(/\D/g, '');

    // 1. Fast webhook sync first (works instantly without requiring OAuth token!)
    try {
      const webhookPromise = fetchDebtSyncFromWebhook();
      const timeoutPromise = new Promise<DebtSyncResult>((resolve) => 
        setTimeout(() => resolve({ success: false, paidOrderIds: [], customerDebts: {} }), 2500)
      );
      const webhookRes = await Promise.race([webhookPromise, timeoutPromise]);

      if (webhookRes.success && webhookRes.customers && webhookRes.customers.length > 0) {
        setCustomers(prev => {
          const merged = mergeCustomersFromSheet(prev, webhookRes.customers!);
          try {
            localStorage.setItem('cafe_customers_data', JSON.stringify(merged));
          } catch {}
          return merged;
        });

        const found = webhookRes.customers.find((c: Customer) => {
          const codeDigits = (c.code || '').replace(/\D/g, '');
          if (c.code?.toLowerCase() === cleanCode.toLowerCase()) return true;
          if (inputDigits && codeDigits && codeDigits === inputDigits) return true;
          if (c.name.includes(cleanCode) || (inputDigits && c.name.includes(inputDigits))) return true;
          return false;
        });
        if (found) return found;
      }
    } catch (e) {
      console.warn('Webhook employee verify notice:', e);
    }

    // 2. Only attempt Sheets API if we actually have an active OAuth token
    if (googleAccessToken) {
      const spreadsheetId = activeSpreadsheetId || DEFAULT_SPREADSHEET_ID;
      try {
        const res = await fetchEmployeesAndCustomersFromGoogleSheet(googleAccessToken, spreadsheetId);
        if (res.success && res.customers.length > 0) {
          setCustomers(prev => {
            const merged = mergeCustomersFromSheet(prev, res.customers);
            localStorage.setItem('cafe_customers_data', JSON.stringify(merged));
            return merged;
          });

          const found = res.customers.find(c => {
            const codeDigits = (c.code || '').replace(/\D/g, '');
            if (c.code?.toLowerCase() === cleanCode.toLowerCase()) return true;
            if (inputDigits && codeDigits && codeDigits === inputDigits) return true;
            if (c.name.includes(cleanCode) || (inputDigits && c.name.includes(inputDigits))) return true;
            return false;
          });

          return found || null;
        }
      } catch (err) {
        console.warn('Error verifying employee against sheet:', err);
      }
    }

    return null;
  }, [activeSpreadsheetId, googleAccessToken]);

  const handlePushMenuToSheet = async (): Promise<boolean> => {
    const token = googleAccessToken || await getAccessToken();
    const sheetId = activeSpreadsheetId || DEFAULT_SPREADSHEET_ID;
    if (!token || !sheetId) {
      return false;
    }
    setIsMenuSyncing(true);
    try {
      const ok = await syncMenuItemsToGoogleSheet(token, sheetId, menuItems);
      return ok;
    } finally {
      setIsMenuSyncing(false);
    }
  };

  // Background Auto-Refresh for Menu items & Employees from Google Sheet
  useEffect(() => {
    const spreadsheetId = activeSpreadsheetId || DEFAULT_SPREADSHEET_ID;
    if (!spreadsheetId) return;

    // 1. Initial silent background sync on start
    let lastRefreshAt = Date.now();
    const initialTimer = setTimeout(() => {
      handleSyncMenuFromSheet().catch(() => {});
      handleSyncEmployeesFromSheet().catch(() => {});
    }, 1500);

    // 2. Periodic background polling every 2 minutes (only when tab is visible)
    const interval = setInterval(() => {
      if (document.visibilityState === 'visible') {
        lastRefreshAt = Date.now();
        handleSyncMenuFromSheet().catch(() => {});
        handleSyncEmployeesFromSheet().catch(() => {});
      }
    }, 120000);

    // 3. Auto-sync when tab regains visibility (throttled to at most once every 45s)
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible' && Date.now() - lastRefreshAt > 45000) {
        lastRefreshAt = Date.now();
        handleSyncMenuFromSheet().catch(() => {});
        handleSyncEmployeesFromSheet().catch(() => {});
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      clearTimeout(initialTimer);
      clearInterval(interval);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [activeSpreadsheetId, googleAccessToken, handleSyncMenuFromSheet, handleSyncEmployeesFromSheet]);

  // Google Handlers
  const handleConnectGoogle = async () => {
    try {
      setIsGoogleConnecting(true);
      const res = await googleSignIn();
      if (res) {
        setGoogleUser(res.user);
        setGoogleAccessToken(res.accessToken);
        
        let sheetId = activeSpreadsheetId || DEFAULT_SPREADSHEET_ID;
        setActiveSpreadsheetId(sheetId);

        // Ensure spreadsheet tabs exist
        await ensureSpreadsheetTabsAndHeaders(res.accessToken, sheetId).catch(console.warn);

        // Sync all pending orders immediately to Google Sheets!
        if (orders.length > 0) {
          await bulkSyncOrdersToGoogleSheet(res.accessToken, sheetId, orders, customers).catch(console.warn);
        }
      }
    } catch (err: any) {
      console.error('Failed to connect Google Sheets:', err);
    } finally {
      setIsGoogleConnecting(false);
    }
  };

  const handleDisconnectGoogle = async () => {
    await logoutGoogle();
    setGoogleUser(null);
    setGoogleAccessToken(null);
  };

  const handleCreateNewSheet = async () => {
    const token = googleAccessToken || await getAccessToken();
    if (!token) {
      throw new Error('يرجى تسجيل الدخول بحساب Google أولاً.');
    }
    const info = await createCafeOrdersSpreadsheet(token);
    setActiveSpreadsheetId(info.spreadsheetId);
    setActiveSpreadsheetTitle(info.title);

    // Initial sync of existing orders and customers if any exist
    if (orders.length > 0) {
      await bulkSyncOrdersToGoogleSheet(token, info.spreadsheetId, orders, customers).catch(console.error);
    }
    if (customers.length > 0) {
      await syncCustomersToGoogleSheet(token, info.spreadsheetId, customers).catch(console.error);
    }
    if (menuItems.length > 0) {
      await syncMenuItemsToGoogleSheet(token, info.spreadsheetId, menuItems).catch(console.error);
    }
  };

  const handleLinkExistingSheet = async (idOrUrl: string) => {
    const token = googleAccessToken || await getAccessToken();
    if (!token) {
      throw new Error('يرجى تسجيل الدخول بحساب Google أولاً.');
    }
    let sheetId = idOrUrl.trim();
    const match = idOrUrl.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
    if (match && match[1]) {
      sheetId = match[1];
    }
    const verified = await verifyGoogleSheet(token, sheetId);
    setActiveSpreadsheetId(sheetId);
    setActiveSpreadsheetTitle(verified.title);

    await ensureSpreadsheetTabsAndHeaders(token, sheetId).catch(console.warn);
    await handleSyncMenuFromSheet();
  };

  const handleSyncAllOrders = async () => {
    const token = googleAccessToken || await getAccessToken();
    if (!token || !activeSpreadsheetId) {
      throw new Error('تأكد من تسجيل الدخول بحساب Google وربط الشيت أولاً.');
    }
    await bulkSyncOrdersToGoogleSheet(token, activeSpreadsheetId, orders, customers);
  };

  const handleSyncCustomers = async () => {
    const token = googleAccessToken || await getAccessToken();
    if (!token || !activeSpreadsheetId) {
      throw new Error('تأكد من تسجيل الدخول بحساب Google وربط الشيت أولاً.');
    }
    await syncCustomersToGoogleSheet(token, activeSpreadsheetId, customers);
  };

  // Save to localStorage on change
  useEffect(() => {
    localStorage.setItem('cafe_customers_data', JSON.stringify(customers));
  }, [customers]);

  useEffect(() => {
    localStorage.setItem('cafe_orders_data_v2', JSON.stringify(orders));
  }, [orders]);

  useEffect(() => {
    localStorage.setItem('cafe_menu_data_v2', JSON.stringify(menuItems));
  }, [menuItems]);

  useEffect(() => {
    localStorage.setItem('cafe_txns_data', JSON.stringify(transactions));
  }, [transactions]);

  // Derived KPIs synchronized with sheet
  const kpis = useMemo(() => {
    return calculateSheetKPIs(customers, orders);
  }, [customers, orders]);

  // Cart operations
  const handleAddToCart = (
    item: MenuItem, 
    options?: { sugar?: string; size?: string; sizePriceDelta?: number; notes?: string }
  ) => {
    if (!isAdminMode && !isCurrentTimeWithinHours()) {
      alert('عفواً، لا يمكن إضافة طلبات خارج مواعيد العمل الرسمية للبوفية (من 8:00 ص حتى 3:30 م).');
      return;
    }

    if (item.available === false) {
      alert('عفواً، هذا الصنف غير متوفر حالياً في بوفية اسمنت العامرية.');
      return;
    }

    const sizeDelta = options?.sizePriceDelta || 0;
    const unitPrice = item.price + sizeDelta;
    const cartItemId = `${item.id}-${options?.sugar || 'default'}-${options?.size || 'regular'}-${options?.notes || ''}`;

    setCart(prev => {
      const existing = prev.find(ci => ci.cartItemId === cartItemId);
      if (existing) {
        return prev.map(ci => 
          ci.cartItemId === cartItemId 
            ? { ...ci, quantity: ci.quantity + 1, itemTotal: (ci.quantity + 1) * unitPrice }
            : ci
        );
      }
      return [
        ...prev,
        {
          cartItemId,
          item,
          quantity: 1,
          selectedSugar: options?.sugar,
          selectedSize: options?.size,
          sizePriceDelta: sizeDelta,
          notes: options?.notes,
          itemTotal: unitPrice,
        }
      ];
    });
  };

  const handleAddFreeGiftToCart = (item: MenuItem) => {
    const cartItemId = `free-gift-${item.id}-${Date.now()}`;
    setCart(prev => [
      ...prev,
      {
        cartItemId,
        item,
        quantity: 1,
        sizePriceDelta: 0,
        notes: 'هدية مجانية من عجلة الحظ 🎁',
        itemTotal: 0,
        isFreeGift: true,
      }
    ]);
    setIsCartOpen(true);
  };

  const handleUpdateQuantity = (cartItemId: string, delta: number) => {
    setCart(prev => {
      return prev.map(ci => {
        if (ci.cartItemId === cartItemId) {
          const newQty = ci.quantity + delta;
          if (newQty <= 0) return null;
          if (ci.isFreeGift) {
            return {
              ...ci,
              quantity: newQty,
              itemTotal: 0,
            };
          }
          const unitPrice = ci.item.price + ci.sizePriceDelta;
          return {
            ...ci,
            quantity: newQty,
            itemTotal: newQty * unitPrice,
          };
        }
        return ci;
      }).filter(Boolean) as CartItem[];
    });
  };

  const handleRemoveFromCart = (cartItemId: string) => {
    setCart(prev => prev.filter(ci => ci.cartItemId !== cartItemId));
  };

  const handleClearCart = () => {
    setCart([]);
  };

  // Checkout handling
  const handleCheckoutComplete = (newOrder: Order) => {
    // Strict guard: No orders allowed outside official working hours unless in Admin mode
    if (!isAdminMode && !isCurrentTimeWithinHours()) {
      alert('عفواً، لا يمكن إتمام الطلب خارج مواعيد العمل الرسمية للبوفية.');
      return;
    }

    // 0. Deduplication guard against rapid multi-calls
    if (orders.some(o => o.id === newOrder.id)) {
      return;
    }

    const now = Date.now();
    const customerKey = (newOrder.customerId || newOrder.customerName || '').trim().toLowerCase();
    const isSharedWalkInOrGuest =
      !newOrder.customerId ||
      newOrder.customerId === 'CUST-EXTERNAL' ||
      newOrder.customerId === 'CUST-1000' ||
      newOrder.customerId.startsWith('CUST-GUEST') ||
      customerKey.includes('خارجي') ||
      customerKey.includes('ضيوف');

    const itemsKey = newOrder.items
      .map(i => `${i.name}_${i.quantity}_${i.size || ''}_${i.sugar || ''}`)
      .sort()
      .join('|');

    // Only guard against accidental rapid double-tap (< 8 seconds) for the exact same registered employee
    const isDuplicate = !isSharedWalkInOrGuest && recentOrdersRef.current.some(recent => {
      const isSameCustomer = recent.customerKey === customerKey;
      const isSameItems = recent.itemsKey === itemsKey;
      const isRecent = (now - recent.timestamp) < 8000;
      return isSameCustomer && isSameItems && isRecent;
    });

    if (isDuplicate) {
      console.warn('Blocked rapid accidental double-tap order:', newOrder.id, customerKey);
      return;
    }

    recentOrdersRef.current = [
      { orderId: newOrder.id, customerKey, itemsKey, timestamp: now },
      ...recentOrdersRef.current.filter(r => (now - r.timestamp) < 30000)
    ];

    // 1. Prepend order
    setOrders(prev => [newOrder, ...prev]);

    // 2. If customer debt is involved, update customer account
    if (newOrder.customerId) {
      let updatedCustomersList = customers;
      setCustomers(prev => {
        updatedCustomersList = prev.map(c => {
          if (c.id === newOrder.customerId) {
            const newTotalOrders = c.totalOrders + newOrder.totalAmount;
            const newTotalPaid = c.totalPaid + newOrder.paidAmount;
            const newDebt = c.remainingDebt + newOrder.remainingAmount;
            return {
              ...c,
              totalOrders: newTotalOrders,
              totalPaid: newTotalPaid,
              remainingDebt: newDebt,
              status: newDebt > 0 ? 'مدين' : 'مسدد بالكامل',
              lastActivity: newOrder.createdAt,
            };
          }
          return c;
        });
        return updatedCustomersList;
      });

      // Defer customer debt sheet sync by 5s so the new order gets 100% exclusive priority first!
      const customersSnapshot = updatedCustomersList;
      setTimeout(() => {
        enqueueCustomersDebtSync(customersSnapshot);
      }, 5000);

      // If partial paid, record transaction
      if (newOrder.paidAmount > 0) {
        setTransactions(prev => [
          {
            id: `TXN-${Date.now().toString().slice(-4)}`,
            createdAt: newOrder.createdAt,
            customerId: newOrder.customerId!,
            customerName: newOrder.customerName || 'عميل',
            amount: newOrder.paidAmount,
            paymentMethod: newOrder.paymentMethod === 'debt_account' ? 'cash' : (newOrder.paymentMethod as any),
            receiptNumber: `REC-${newOrder.orderNumber}`,
            notes: 'دفعة سداد مع الفاتورة',
          },
          ...prev,
        ]);
      }
    }

    // 3. Mark order as syncing BEFORE opening receipt so it NEVER shows a fake green check prematurely
    const orderId = newOrder.id;
    setOrderSyncStatus(prev => ({ ...prev, [orderId]: 'syncing' }));
    setReceiptOrder(newOrder);
    sounds.playOrderSuccess();

    // 4. Send the new order DIRECTLY and IMMEDIATELY to Google Sheets
    let cust = newOrder.customerId ? (customers.find(c => c.id === newOrder.customerId) || INITIAL_CUSTOMERS.find(c => c.id === newOrder.customerId)) : null;
    if (!cust && newOrder.customerName) {
      cust = customers.find(c => c.name === newOrder.customerName) || INITIAL_CUSTOMERS.find(c => c.name === newOrder.customerName) || null;
    }
    if (!cust) {
      const oDigits = extractEmployeeDigits(newOrder.customerId) || extractEmployeeDigits(newOrder.customerName);
      if (oDigits) {
        cust = customers.find(c => extractEmployeeDigits(c.code) === oDigits || extractEmployeeDigits(c.name) === oDigits) ||
               INITIAL_CUSTOMERS.find(c => extractEmployeeDigits(c.code) === oDigits || extractEmployeeDigits(c.name) === oDigits) || null;
      }
    }
    
    // Direct immediate verified send via Serverless Proxy / Sheets
    sendOrderDirectlyToGoogleSheets(newOrder, cust, googleAccessToken, activeSpreadsheetId)
      .then(ok => {
        setOrderSyncStatus(prev => ({ ...prev, [orderId]: ok ? 'synced' : 'failed' }));
      })
      .catch(() => {
        setOrderSyncStatus(prev => ({ ...prev, [orderId]: 'failed' }));
      });

    // Clear one-time admin selected customer after completing order so next walk-in order isn't accidentally billed to them
    if (isAdminMode && adminOrderCustomer) {
      setAdminOrderCustomer(null);
    }
  };

  // Payment Settlement handling with background synchronization
  const handleRecordPayment = (txn: PaymentTransaction) => {
    sounds.playPaymentSuccess();
    setTransactions(prev => {
      const updatedTxns = [txn, ...prev];
      try {
        localStorage.setItem('cafe_txns_data', JSON.stringify(updatedTxns));
      } catch {}
      return updatedTxns;
    });

    // 1. Mark unpaid orders as paid and reduce order remainingAmount
    let paymentRemaining = txn.amount;
    setOrders(prevOrders => {
      const updatedOrders = prevOrders.map(order => {
        const matchesCustomer =
          order.customerId === txn.customerId ||
          (txn.customerName && order.customerName && (
            order.customerName.includes(txn.customerName) ||
            txn.customerName.includes(order.customerName)
          ));

        if (matchesCustomer && order.remainingAmount > 0 && paymentRemaining > 0) {
          const deduction = Math.min(order.remainingAmount, paymentRemaining);
          paymentRemaining -= deduction;
          const newRemaining = order.remainingAmount - deduction;
          const newPaid = (order.paidAmount || 0) + deduction;
          return {
            ...order,
            paidAmount: newPaid,
            remainingAmount: newRemaining,
          };
        }
        return order;
      });

      try {
        localStorage.setItem('cafe_orders_data_v2', JSON.stringify(updatedOrders));
      } catch {}
      return updatedOrders;
    });

    // 2. Update customer balances
    let updatedList = customers;
    setCustomers(prev => {
      updatedList = prev.map(c => {
        if (c.id === txn.customerId) {
          const newPaid = c.totalPaid + txn.amount;
          const newDebt = Math.max(0, c.remainingDebt - txn.amount);
          return {
            ...c,
            totalPaid: newPaid,
            remainingDebt: newDebt,
            status: newDebt > 0 ? 'مدين' : 'مسدد بالكامل',
            lastActivity: txn.createdAt,
          };
        }
        return c;
      });
      try {
        localStorage.setItem('cafe_customers_data', JSON.stringify(updatedList));
      } catch {}
      return updatedList;
    });

    // Enqueue updated balances to Google Sheets
    enqueueCustomersDebtSync(updatedList);
  };

  // Add Customer handling (deduplicated & automatically synced to cloud)
  const handleSaveCustomer = (newCustomer: Customer) => {
    const merged = deduplicateCustomers([newCustomer, ...customers]);
    setCustomers(merged);
    localStorage.setItem('cafe_customers_data', JSON.stringify(merged));

    // Automatically send employee data to 'بينات الموظفين' sheet!
    enqueueNewEmployeeSync(newCustomer);
    // Send to accounts sheet
    enqueueNewCustomerSync(newCustomer);
    // Sync debts list
    enqueueCustomersDebtSync(merged);

    // Direct automatic cloud synchronization
    handleSyncAllCustomersAndEmployeesToSheet(false, merged).catch(() => {});
  };

  // Import customers from CSV
  const handleImportCustomers = (imported: Partial<Customer>[]) => {
    setCustomers(prev => {
      const updated = [...prev];
      imported.forEach(imp => {
        if (!imp.name) return;
        const existingIdx = updated.findIndex(c => c.name.trim() === imp.name!.trim());
        if (existingIdx >= 0) {
          updated[existingIdx] = {
            ...updated[existingIdx],
            totalOrders: imp.totalOrders ?? updated[existingIdx].totalOrders,
            totalPaid: imp.totalPaid ?? updated[existingIdx].totalPaid,
            remainingDebt: imp.remainingDebt ?? updated[existingIdx].remainingDebt,
            category: imp.category ?? updated[existingIdx].category,
            notes: imp.notes ?? updated[existingIdx].notes,
            status: (imp.remainingDebt ?? updated[existingIdx].remainingDebt) > 0 ? 'مدين' : 'مسدد بالكامل',
          };
        } else {
          updated.push({
            id: `CUST-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
            code: `CUST-${Math.floor(1005 + Math.random() * 50)}`,
            name: imp.name!,
            category: imp.category || 'موظف',
            totalOrders: imp.totalOrders || 0,
            totalPaid: imp.totalPaid || 0,
            remainingDebt: imp.remainingDebt || 0,
            creditLimit: 500,
            status: (imp.remainingDebt || 0) > 0 ? 'مدين' : 'مسدد بالكامل',
            notes: imp.notes || 'مستورد من الشيت',
            lastActivity: new Date().toISOString(),
          });
        }
      });
      return updated;
    });
  };

  const handleClearOrders = () => {
    setOrders([]);
    setTransactions([]);
    setCustomers(prev => {
      const reset = prev.map(c => ({
        ...c,
        totalOrders: 0,
        totalPaid: 0,
        remainingDebt: 0,
        status: 'مسدد بالكامل' as const,
      }));
      try {
        localStorage.setItem('cafe_customers_data', JSON.stringify(reset));
      } catch {}
      return reset;
    });
    localStorage.removeItem('cafe_orders_data');
    localStorage.removeItem('cafe_orders_data_v2');
    localStorage.removeItem('cafe_txns_data');
    setOrderSyncFeedback({
      type: 'success',
      message: '✅ تم مسح جميع الطلبات التجريبية وتصفير العدادات بنجاح. التطبيق جاهز للتشغيل الفعلي!'
    });
  };

  const handleResetToDefault = () => {
    setCustomers(INITIAL_CUSTOMERS);
    setOrders(INITIAL_ORDERS);
    setMenuItems(INITIAL_MENU_ITEMS);
    setTransactions(INITIAL_TRANSACTIONS);
    setCart([]);
    localStorage.removeItem('cafe_customers_data');
    localStorage.removeItem('cafe_orders_data');
    localStorage.removeItem('cafe_orders_data_v2');
    localStorage.removeItem('cafe_menu_data');
    localStorage.removeItem('cafe_menu_data_v2');
    localStorage.removeItem('cafe_txns_data');
  };

  // Clear active customer session completely
  const handleClearActiveCustomer = useCallback(() => {
    setActiveCustomerId(null);
    setActiveCustomerCode(null);
    setPersistedCustomerObj(null);
    setAdminOrderCustomer(null);
    setIsAdminMode(false);
    setCart([]);
    setIsCartOpen(false);
    setActiveTab('menu');
    try {
      localStorage.removeItem('cafe_active_customer_id');
      localStorage.removeItem('cafe_active_customer_code');
      localStorage.removeItem('cafe_active_customer_obj');
      localStorage.removeItem('cafe_is_admin_mode');
      localStorage.removeItem('cafe_active_tab');
      sessionStorage.removeItem('cafe_active_customer_id');
      sessionStorage.removeItem('cafe_active_customer_code');
      sessionStorage.removeItem('cafe_active_customer_obj');
      sessionStorage.removeItem('cafe_is_admin_mode');
    } catch {}
  }, []);

  // Handlers for Onboarding & Portal
  const handleEmployeeVerified = (emp: Customer) => {
    setIsAdminMode(false); // Employees are never in admin/cashier mode
    setCustomers(prev => {
      if (!prev.some(c => c.id === emp.id || c.code === emp.code)) {
        const updated = [emp, ...prev];
        try {
          localStorage.setItem('cafe_customers_data', JSON.stringify(updated));
        } catch {}
        return updated;
      }
      return prev;
    });
    setActiveCustomerId(emp.id);
    setActiveCustomerCode(emp.code || null);
    setPersistedCustomerObj(emp);
    try {
      localStorage.setItem('cafe_active_customer_id', emp.id);
      sessionStorage.setItem('cafe_active_customer_id', emp.id);
      if (emp.code) {
        localStorage.setItem('cafe_active_customer_code', emp.code);
        sessionStorage.setItem('cafe_active_customer_code', emp.code);
      }
      localStorage.setItem('cafe_active_customer_obj', JSON.stringify(emp));
      sessionStorage.setItem('cafe_active_customer_obj', JSON.stringify(emp));
    } catch {}
    setActiveTab('menu');
    // Immediately pull the latest actual debt from Google Sheet so the employee sees their true balance
    handleSyncPaidOrdersAndDebts().catch(() => {});
  };

  const handleRegisterNewEmployee = (newEmp: Customer) => {
    setIsAdminMode(false);
    const regKey = `${newEmp.code || ''}_${newEmp.name || ''}`.trim().toLowerCase();
    if (registeredEmployeesRef.current.has(regKey) || registeredEmployeesRef.current.has(newEmp.id)) {
      setActiveCustomerId(newEmp.id);
      setActiveCustomerCode(newEmp.code || null);
      setPersistedCustomerObj(newEmp);
      try {
        localStorage.setItem('cafe_active_customer_id', newEmp.id);
        sessionStorage.setItem('cafe_active_customer_id', newEmp.id);
        if (newEmp.code) {
          localStorage.setItem('cafe_active_customer_code', newEmp.code);
          sessionStorage.setItem('cafe_active_customer_code', newEmp.code);
        }
        localStorage.setItem('cafe_active_customer_obj', JSON.stringify(newEmp));
        sessionStorage.setItem('cafe_active_customer_obj', JSON.stringify(newEmp));
      } catch {}
      return;
    }
    registeredEmployeesRef.current.add(regKey);
    registeredEmployeesRef.current.add(newEmp.id);

    const merged = deduplicateCustomers([newEmp, ...customers]);
    setCustomers(merged);
    setActiveCustomerId(newEmp.id);
    setActiveCustomerCode(newEmp.code || null);
    setPersistedCustomerObj(newEmp);
    try {
      localStorage.setItem('cafe_customers_data', JSON.stringify(merged));
      localStorage.setItem('cafe_active_customer_id', newEmp.id);
      sessionStorage.setItem('cafe_active_customer_id', newEmp.id);
      if (newEmp.code) {
        localStorage.setItem('cafe_active_customer_code', newEmp.code);
        sessionStorage.setItem('cafe_active_customer_code', newEmp.code);
      }
      localStorage.setItem('cafe_active_customer_obj', JSON.stringify(newEmp));
      sessionStorage.setItem('cafe_active_customer_obj', JSON.stringify(newEmp));
    } catch {}

    // Fast non-blocking background sync directly via webhook
    appendNewCustomerViaWebhook(newEmp).catch(console.warn);
  };

  const handleSyncEmployeesToSheet = async () => {
    const token = googleAccessToken || await getAccessToken();
    const webhookUrl = getStoredWebhookUrl();
    if (!token && !webhookUrl) {
      throw new Error('يرجى تسجيل الدخول بحساب Google أو ربط الشيت أولاً لمزامنة ورقة بينات الموظفين.');
    }
    const uniqueList = deduplicateCustomers(customers);
    if (token && activeSpreadsheetId) {
      const res = await syncAllEmployeesToEmployeesSheet(token, activeSpreadsheetId, uniqueList);
      return res.appended;
    }
    if (webhookUrl) {
      await syncAllEmployeesViaWebhook(uniqueList, webhookUrl);
      return uniqueList.length;
    }
    return 0;
  };

  const handleSyncAllCustomersAndEmployeesToSheet = async (
    forceOverwrite: boolean = false,
    listToSync?: Customer[]
  ) => {
    const token = googleAccessToken || await getAccessToken();
    const webhookUrl = getStoredWebhookUrl();

    if (!token && !webhookUrl) {
      throw new Error('يرجى تسجيل الدخول بحساب Google أو ربط الشيت أولاً للتمكن من نقل البيانات.');
    }

    const currentList = deduplicateCustomers(listToSync || customers);
    let employeesResult = { appended: 0, total: currentList.length, alreadyPresent: 0, sheetName: EMPLOYEES_SHEET_NAME };
    let accountsOk = false;

    // 1. Direct Google Sheets API v4
    if (token && activeSpreadsheetId) {
      await ensureSpreadsheetTabsAndHeaders(token, activeSpreadsheetId).catch(() => {});
      
      try {
        if (forceOverwrite) {
          const count = await forceOverwriteEmployeesSheet(token, activeSpreadsheetId, currentList);
          employeesResult = { appended: count, total: count, alreadyPresent: 0, sheetName: EMPLOYEES_SHEET_NAME };
        } else {
          employeesResult = await syncAllEmployeesToEmployeesSheet(token, activeSpreadsheetId, currentList);
        }
      } catch (err) {
        console.warn('Sync employees to sheet notice:', err);
      }

      try {
        accountsOk = await syncCustomersToGoogleSheet(token, activeSpreadsheetId, currentList);
      } catch (err) {
        console.warn('Sync customers to accounts notice:', err);
      }
    }

    // 2. Webhook
    if (webhookUrl) {
      await syncAllEmployeesViaWebhook(currentList, webhookUrl).catch(() => {});
      await syncCustomersViaWebhook(currentList, webhookUrl).catch(() => {});
      if (!employeesResult.appended && !employeesResult.alreadyPresent) {
        employeesResult = { appended: currentList.length, total: currentList.length, alreadyPresent: 0, sheetName: EMPLOYEES_SHEET_NAME };
      }
      accountsOk = true;
    }

    return { employeesResult, accountsOk };
  };

  const [isSyncingOrders, setIsSyncingOrders] = useState(false);
  const [orderSyncFeedback, setOrderSyncFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);

  const handleSyncAllOrdersToSheet = async (): Promise<number> => {
    setIsSyncingOrders(true);
    setOrderSyncFeedback(null);
    try {
      let token = googleAccessToken || await getAccessToken();
      const sheetId = activeSpreadsheetId || DEFAULT_SPREADSHEET_ID;

      if (!token) {
        const res = await googleSignIn();
        if (!res?.accessToken) {
          throw new Error('يرجى تسجيل الدخول بحساب Google للتمكن من مزامنة الطلبات مع الشيت.');
        }
        token = res.accessToken;
        setGoogleUser(res.user);
        setGoogleAccessToken(res.accessToken);
      }

      await ensureSpreadsheetTabsAndHeaders(token, sheetId).catch(() => {});
      const count = await bulkSyncOrdersToGoogleSheet(token, sheetId, orders, customers);
      setOrderSyncFeedback({
        type: 'success',
        message: count > 0 
          ? `تم بنجاح نقل وتحديث ${count} طلب جديد إلى ورقة «سجل_الطلبات» في الشيت!`
          : 'كافة الطلبات والفواتير متزامنة ومسجلة بالفعل في الشيت 100%!'
      });
      return count;
    } catch (err: any) {
      setOrderSyncFeedback({
        type: 'error',
        message: err?.message || 'تعذر مزامنة الطلبات مع الشيت حالياً. تأكد من صلاحيات الشيت.'
      });
      throw err;
    } finally {
      setIsSyncingOrders(false);
    }
  };

  // Pull registered employees and accounts from Google Sheet immediately and continuously every 10 seconds
  useEffect(() => {
    handleSyncEmployeesFromSheet().catch(() => {});
    const interval = setInterval(() => {
      handleSyncEmployeesFromSheet().catch(() => {});
    }, 10000);
    return () => clearInterval(interval);
  }, [handleSyncEmployeesFromSheet]);

  const handleSelectGuest = (guestName?: string) => {
    const displayName = guestName || 'عميل نقدي خارجي';
    let guestCust = customers.find(c => c.category === 'عميل خارجي' && c.name === displayName);
    if (!guestCust) {
      guestCust = {
        id: `CUST-GUEST-${Date.now()}`,
        code: 'GUEST',
        name: displayName,
        category: 'عميل خارجي',
        totalOrders: 0,
        totalPaid: 0,
        remainingDebt: 0,
        creditLimit: 0,
        status: 'مسدد بالكامل',
        notes: 'طلب نقدي لزائر خارجي (دفع كاش فوري)',
        lastActivity: new Date().toISOString(),
      };
      setCustomers(prev => {
        const updated = [guestCust!, ...prev];
        try {
          localStorage.setItem('cafe_customers_data', JSON.stringify(updated));
        } catch {}
        return updated;
      });
    }
    setActiveCustomerId(guestCust.id);
    setActiveCustomerCode('GUEST');
    setPersistedCustomerObj(guestCust);
    try {
      localStorage.setItem('cafe_active_customer_id', guestCust.id);
      sessionStorage.setItem('cafe_active_customer_id', guestCust.id);
      localStorage.setItem('cafe_active_customer_code', 'GUEST');
      sessionStorage.setItem('cafe_active_customer_code', 'GUEST');
      localStorage.setItem('cafe_active_customer_obj', JSON.stringify(guestCust));
      sessionStorage.setItem('cafe_active_customer_obj', JSON.stringify(guestCust));
    } catch {}
    setActiveTab('menu');
  };

  const totalCartCount = cart.reduce((sum, item) => sum + item.quantity, 0);
  const totalCartPrice = cart.reduce((sum, item) => sum + item.itemTotal, 0);

  return (
    <div className="min-h-screen flex flex-col bg-[#fcfbf9] text-[#1e1b18]">
      {/* Outside official working hours (8:00 AM - 3:30 PM Cairo time, or Friday & Saturday weekend): 
          Strictly show Closed Notice to all employees and visitors - only Admin / Cashier with PIN 11803 can enter */}
      {!isAdminMode && isWorkingHoursEnforced() && !isCurrentTimeWithinHours() ? (
        <ClosedHoursNotice 
          onSwitchToAdmin={() => setIsAdminMode(true)} 
        />
      ) : !activeCustomer && !isAdminMode ? (
        <WelcomeOrderPortal
          customers={customers}
          onEmployeeVerified={(emp) => handleEmployeeVerified(emp)}
          onRegisterNewEmployee={(newEmp) => handleRegisterNewEmployee(newEmp)}
          onSelectGuest={(guestName) => handleSelectGuest(guestName)}
          onSwitchToAdmin={() => setIsAdminMode(true)}
          onVerifyEmployeeCloud={handleVerifyEmployeeCloud}
        />
      ) : (
        <>
          {/* App Header with Tabs & Sheet Status */}
          <Header
            activeTab={activeTab}
            setActiveTab={setActiveTab}
            cart={cart}
            setIsCartOpen={setIsCartOpen}
            onOpenQuickPayment={() => {
              setPaymentTargetCustomer(null);
              setIsPaymentModalOpen(true);
            }}
            onOpenAddCustomer={() => setIsAddCustomerModalOpen(true)}
            onOpenLuckyWheel={() => {
              if (isEmployee) setIsLuckyWheelOpen(true);
            }}
            onOpenShiftSummary={() => setIsShiftSummaryOpen(true)}
            totalDebt={kpis.totalDebt}
            activeCustomer={activeCustomer}
            onSwitchCustomer={handleClearActiveCustomer}
            onOpenCustomerSettle={() => setIsCustomerSettleOpen(true)}
            isAdminMode={isAdminMode}
            onToggleAdminMode={isAdminMode ? () => setIsAdminMode(false) : handleOpenAdminPrompt}
            searchQuery={searchQuery}
            setSearchQuery={setSearchQuery}
            isEmployee={isEmployee}
          />

          {/* Main Content Area */}
          <main className="flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 lg:px-8 py-6">
            {isAdminMode && resolvedAdminOrderCustomer && activeTab === 'menu' && (
              <div className="mb-4 bg-emerald-50 border-2 border-emerald-300 rounded-2xl p-3.5 sm:p-4 shadow-xs flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
                <div className="text-right">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-[11px] bg-emerald-700 text-white font-black px-2 py-0.5 rounded-lg">
                      وضع طلب باسم العميل
                    </span>
                    <span className="text-sm font-black text-emerald-950">
                      {resolvedAdminOrderCustomer.name}
                    </span>
                    {resolvedAdminOrderCustomer.code && (
                      <span className="text-xs font-bold text-emerald-800 bg-white px-2 py-0.5 rounded-lg border border-emerald-200">
                        كود: {resolvedAdminOrderCustomer.code}
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-emerald-900 mt-1 font-medium">
                    اختر الأصناف من المنيو وسيسجل الطلب في الشيت باسم هذا العميل مباشرة (سواء نقدي أو على الحساب).
                  </p>
                </div>
                <div className="flex items-center gap-2 self-end sm:self-center shrink-0">
                  <button
                    type="button"
                    onClick={() => setActiveTab('debts')}
                    className="px-3 py-1.5 bg-white hover:bg-emerald-100 text-emerald-900 border border-emerald-300 rounded-xl text-xs font-bold transition-colors cursor-pointer"
                  >
                    تغيير العميل
                  </button>
                  <button
                    type="button"
                    onClick={() => setAdminOrderCustomer(null)}
                    className="px-3 py-1.5 bg-rose-50 hover:bg-rose-600 text-rose-700 hover:text-white border border-rose-200 rounded-xl text-xs font-bold transition-colors cursor-pointer"
                  >
                    إلغاء التحديد
                  </button>
                </div>
              </div>
            )}

            {activeTab === 'menu' && (
              <CafeMenu
                items={menuItems}
                onAddToCart={handleAddToCart}
                onOpenLuckyWheel={isEmployee ? () => setIsLuckyWheelOpen(true) : undefined}
                searchQuery={searchQuery}
                setSearchQuery={setSearchQuery}
                customerGreeting={activeCustomer ? {
                  name: activeCustomer.name,
                  code: activeCustomer.code,
                  isEmployee: isEmployee,
                  remainingDebt: activeCustomer.remainingDebt,
                  creditLimit: activeCustomer.creditLimit,
                } : null}
                onOpenDebts={() => setActiveTab('debts')}
                onSwitchCustomer={handleClearActiveCustomer}
                isEmployee={isEmployee}
                onSwitchToAdmin={handleOpenAdminPrompt}
              />
            )}

            {activeTab === 'debts' && (
              isAdminMode ? (
                /* Admin view: full debitor management sheet */
                <DebtsDashboard
                  customers={customers}
                  orders={orders}
                  kpis={kpis}
                  onOpenSettleModal={(customer) => {
                    setPaymentTargetCustomer(customer);
                    setIsPaymentModalOpen(true);
                  }}
                  onOpenAddCustomer={() => setIsAddCustomerModalOpen(true)}
                  onOpenCustomerStatement={(customer) => setStatementCustomer(customer)}
                  onSelectCustomerForOrder={(customer) => {
                    setAdminOrderCustomer(customer);
                    setActiveTab('menu');
                    if (cart.length > 0) {
                      setIsCartOpen(true);
                    }
                    try {
                      window.scrollTo({ top: 0, behavior: 'smooth' });
                    } catch {}
                  }}
                  onSyncAllCustomersToSheet={handleSyncAllCustomersAndEmployeesToSheet}
                  onSyncEmployeesFromSheet={handleSyncEmployeesFromSheet}
                  activeSpreadsheetId={activeSpreadsheetId}
                  isGoogleConnected={Boolean(googleUser)}
                  onRecordHospitalityOrder={handleCheckoutComplete}
                />
              ) : activeCustomer ? (
                /* Customer Portal View: shows ONLY their own debt, strictly private to this employee */
                <CustomerPortalView
                  customer={activeCustomer}
                  orders={orders}
                  transactions={transactions}
                  onOpenSettleModal={() => setIsCustomerSettleOpen(true)}
                  onViewReceipt={(order) => setReceiptOrder(order)}
                  onSwitchAccount={handleClearActiveCustomer}
                  onGoToMenu={() => setActiveTab('menu')}
                  onOpenLuckyWheel={() => setIsLuckyWheelOpen(true)}
                  onRefreshDebt={handleSyncPaidOrdersAndDebts}
                />
              ) : null
            )}

            {activeTab === 'orders' && (
              <OrdersHistory
                orders={isAdminMode
                  ? orders
                  : (activeCustomer
                    ? orders.filter(o => {
                        if (o.customerId === activeCustomer.id) return true;
                        if (activeCustomer.code && o.customerName && o.customerName.includes(activeCustomer.code)) return true;
                        const cDigits = extractEmployeeDigits(activeCustomer.code) || extractEmployeeDigits(activeCustomer.name);
                        const oDigits = extractEmployeeDigits(o.customerName) || extractEmployeeDigits(o.customerId);
                        if (cDigits && oDigits && cDigits === oDigits) return true;
                        return false;
                      })
                    : []
                  )
                }
                onViewReceipt={(order) => setReceiptOrder(order)}
                onSyncOrdersToSheet={isAdminMode ? handleSyncAllOrdersToSheet : undefined}
                isSyncingOrders={isSyncingOrders}
                googleUser={googleUser}
                onConnectGoogle={isAdminMode ? handleConnectGoogle : undefined}
                syncFeedback={isAdminMode ? orderSyncFeedback : null}
                onDismissFeedback={() => setOrderSyncFeedback(null)}
                isAdmin={isAdminMode}
                currentCustomerName={activeCustomer?.name}
              />
            )}
          </main>
        </>
      )}

      {/* Floating Bottom Cart Bar for Quick Mobile Access */}
      {totalCartCount > 0 && !isCartOpen && (
        <div className="fixed bottom-4 left-4 right-4 z-30 max-w-md mx-auto print:hidden">
          <button
            onClick={() => setIsCartOpen(true)}
            className="w-full bg-[#26201b] hover:bg-[#c48956] text-white p-3.5 rounded-2xl shadow-xl flex items-center justify-between transition-all cursor-pointer border border-[#3e362f]"
          >
            <div className="flex items-center gap-2.5">
              <div className="w-8 h-8 rounded-xl bg-[#c48956] text-white flex items-center justify-center font-black text-sm">
                <ShoppingCart className="w-4 h-4" />
              </div>
              <div className="text-right">
                <div className="text-xs text-[#a89e92]">
                  {isAdminMode && resolvedAdminOrderCustomer
                    ? `باسم: ${resolvedAdminOrderCustomer.name}`
                    : 'الطلب الحالي جاهز'}
                </div>
                <div className="text-sm font-black">{totalCartCount} أصناف محددة</div>
              </div>
            </div>

            <div className="flex items-center gap-3">
              <span className="text-base font-black text-amber-300">
                {formatCurrency(totalCartPrice)}
              </span>
              <span className="text-xs bg-white text-[#26201b] px-3 py-1.5 rounded-xl font-bold">
                عرض وإتمام الطلب
              </span>
            </div>
          </button>
        </div>
      )}

      {/* Cart Drawer */}
      <CartDrawer
        isOpen={isCartOpen}
        onClose={() => setIsCartOpen(false)}
        cart={cart}
        customers={customers}
        onUpdateQuantity={handleUpdateQuantity}
        onRemoveItem={handleRemoveFromCart}
        onClearCart={handleClearCart}
        onCheckoutComplete={handleCheckoutComplete}
        onOpenAddCustomer={() => setIsAddCustomerModalOpen(true)}
        activeCustomer={activeCustomer}
        adminOrderCustomer={resolvedAdminOrderCustomer}
        onClearAdminOrderCustomer={() => setAdminOrderCustomer(null)}
        isAdminMode={isAdminMode}
      />

      {/* Modals */}
      <ReceiptModal
        order={receiptOrder}
        onClose={() => setReceiptOrder(null)}
        syncStatus={
          receiptOrder
            ? (orderSyncStatus[receiptOrder.id] || (getSyncedOrderIds().has(receiptOrder.id) ? 'synced' : 'failed'))
            : 'synced'
        }
        onRetrySync={handleRetrySyncOrder}
        onNewOrderForAnotherEmployee={() => {
          setReceiptOrder(null);
          handleClearActiveCustomer();
        }}
      />

      <PaymentModal
        isOpen={isPaymentModalOpen}
        onClose={() => {
          setIsPaymentModalOpen(false);
          setPaymentTargetCustomer(null);
        }}
        customer={paymentTargetCustomer}
        customers={customers}
        onRecordPayment={handleRecordPayment}
      />

      {/* Customer Self-Settle Modal */}
      <CustomerSettleModal
        isOpen={isCustomerSettleOpen}
        onClose={() => setIsCustomerSettleOpen(false)}
        customer={activeCustomer}
        onRecordPayment={handleRecordPayment}
      />

      <CustomerModal
        isOpen={isAddCustomerModalOpen}
        onClose={() => setIsAddCustomerModalOpen(false)}
        onSaveCustomer={handleSaveCustomer}
      />

      <CustomerStatementModal
        customer={statementCustomer}
        orders={orders}
        transactions={transactions}
        onClose={() => setStatementCustomer(null)}
        onOpenSettleModal={(customer) => {
          setPaymentTargetCustomer(customer);
          setIsPaymentModalOpen(true);
        }}
      />

      {/* Lucky Wheel Modal - Strictly for employees */}
      {isEmployee && (
        <LuckyWheelModal
          isOpen={isLuckyWheelOpen}
          onClose={() => setIsLuckyWheelOpen(false)}
          menuItems={menuItems}
          onAddFreeGift={handleAddFreeGiftToCart}
        />
      )}

      {/* Cashier Shift Summary & Day Close Modal */}
      <ShiftSummaryModal
        isOpen={isShiftSummaryOpen}
        onClose={() => setIsShiftSummaryOpen(false)}
        orders={orders}
        transactions={transactions}
      />

      {/* Admin / Cashier PIN Modal */}
      {isAdminPinModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-xs animate-in fade-in">
          <div className="bg-white rounded-3xl max-w-sm w-full p-6 border border-[#e8e2d9] shadow-2xl text-right space-y-4">
            <div className="flex items-center justify-between pb-2 border-b border-[#f0eae1]">
              <div className="flex items-center gap-2">
                <div className="w-9 h-9 rounded-xl bg-amber-100 text-amber-800 flex items-center justify-center font-bold">
                  <Lock className="w-5 h-5 text-amber-700" />
                </div>
                <div>
                  <h3 className="text-base font-black text-[#26201b]">دخول الكاشير والإدارة</h3>
                  <span className="text-[11px] text-[#8c8072]">رمز PIN السري المعتمد</span>
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  setIsAdminPinModalOpen(false);
                  setAdminPinError('');
                  setAdminPinInput('');
                }}
                className="w-8 h-8 rounded-lg hover:bg-[#f2ece4] flex items-center justify-center text-[#7d7367] cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleAdminPinSubmit} className="space-y-3.5">
              <p className="text-xs text-[#7d7367] leading-relaxed">
                أدخل رمز PIN للكاشير (11803) للانتقال المباشر إلى لوحة إدارة المبيعات، كشف الحساب، والمديونيات العامة.
              </p>

              <div>
                <input
                  type="password"
                  inputMode="numeric"
                  value={adminPinInput}
                  onChange={(e) => {
                    setAdminPinInput(normalizeDigits(e.target.value));
                    if (adminPinError) setAdminPinError('');
                  }}
                  maxLength={10}
                  placeholder="أدخل رمز PIN..."
                  autoFocus
                  className="w-full py-3 px-4 bg-[#faf8f5] border-2 border-[#dcd4c8] focus:border-[#c48956] rounded-2xl text-center text-lg font-black tracking-widest text-[#26201b] focus:outline-none transition-all shadow-inner"
                  required
                />
              </div>

              {adminPinError && (
                <div className="p-2.5 bg-rose-50 border border-rose-200 rounded-xl text-rose-700 text-xs font-bold text-center flex items-center justify-center gap-1.5">
                  <AlertCircle className="w-4 h-4 shrink-0 text-rose-600" />
                  <span>{adminPinError}</span>
                </div>
              )}

              <div className="flex items-center gap-2 pt-1">
                <button
                  type="submit"
                  className="flex-1 py-3 bg-[#172338] hover:bg-[#243553] text-white rounded-xl text-xs font-black shadow-md transition-all cursor-pointer"
                >
                  تأكيد ودخول لوحة الكاشير
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setIsAdminPinModalOpen(false);
                    setAdminPinError('');
                    setAdminPinInput('');
                  }}
                  className="py-3 px-4 bg-[#f5f1eb] hover:bg-[#eae3d8] text-[#5c5043] rounded-xl text-xs font-bold transition-all cursor-pointer"
                >
                  إلغاء
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}

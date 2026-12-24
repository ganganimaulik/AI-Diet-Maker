'use client';
/* eslint-disable @typescript-eslint/no-explicit-any */
import { useEffect, useRef, useState } from 'react';
import { ContactEntry, SchedulerState, WhatsAppStatus } from '@/lib/types';

interface UseWhatsAppArgs {
  isAuthenticated: boolean | null;
  activeTab: string;
  currentView: string;
  /** Asks before saving unsaved config edits (see page.tsx); false = don't proceed. */
  ensureConfigSaved: (otherUnsavedChanges?: boolean) => Promise<boolean>;
}

/**
 * WhatsApp worker status polling, contacts and scheduler settings —
 * extracted from page.tsx.
 */
export function useWhatsApp({ isAuthenticated, activeTab, currentView, ensureConfigSaved }: UseWhatsAppArgs) {
  const [whatsappState, setWhatsappState] = useState<WhatsAppStatus>({
    status: 'disconnected',
    qr: '',
    connectedPhone: '',
    connectedName: '',
  });
  const [schedulerState, setSchedulerState] = useState<SchedulerState>({
    isEnabled: false,
    targetTime: '14:00',
    timezone: 'Asia/Kolkata',
    recipientType: 'contact',
    recipientId: '',
    recipientName: '',
    userRecipientType: 'contact',
    userRecipientId: '',
    userRecipientName: '',
    lastSentDate: '',
    lastSentTime: '',
    lastError: '',
    retryCount: 0,
    nextRetryTime: 0,
  });
  const [schedulerLoaded, setSchedulerLoaded] = useState(false);
  const [isSchedulerDirty, setIsSchedulerDirtyState] = useState(false);
  const isSchedulerDirtyRef = useRef(false);
  const revision = useRef(0);
  const setIsSchedulerDirty = (value: boolean) => {
    revision.current++;
    isSchedulerDirtyRef.current = value;
    setIsSchedulerDirtyState(value);
  };
  const [contacts, setContacts] = useState<ContactEntry[]>([]);
  const [isSavingScheduler, setIsSavingScheduler] = useState(false);
  const [testSendStatus, setTestSendStatus] = useState({ status: 'idle', message: '' });

  // Worker health, from /api/whatsapp/status
  const [workerStatus, setWorkerStatus] = useState('UNREACHABLE');
  const [workerDetails, setWorkerDetails] = useState<{ hardware: string; sdk: string } | null>(null);
  const [isResettingWhatsapp, setIsResettingWhatsapp] = useState(false);

  // Ignore status polls started before a phone linking request or cancellation.
  const connectionRevision = useRef(0);
  const updatePairing = async (action: { phone: string } | { requestId: string }) => {
    const start = 'phone' in action;
    const response = await fetch('/api/whatsapp/pairing', {
      method: start ? 'POST' : 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(action)
    });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data) throw new Error(data?.error || 'Could not update WhatsApp linking. Try again.');
    connectionRevision.current++;
    setWhatsappState(prev => prev.status === 'qr_code'
      ? { ...prev, qr: '', pairing: start ? data : undefined }
      : prev);
  };

  const fetchWhatsAppStatus = async () => {
    const connectionAtStart = connectionRevision.current;
    const atStart = revision.current;
    try {
      const res = await fetch('/api/whatsapp/status');
      if (res.ok) {
        const data = await res.json();
        if (data.state && connectionAtStart === connectionRevision.current) setWhatsappState(data.state);
        if (data.scheduler) {
          if (!isSchedulerDirtyRef.current && atStart === revision.current) {
            setSchedulerState(data.scheduler);
            setSchedulerLoaded(true);
          } else {
            // Merge background updates into local state without losing user edits
            setSchedulerState(prev => ({
              ...prev,
              lastSentDate: data.scheduler.lastSentDate,
              lastSentTime: data.scheduler.lastSentTime,
              lastError: data.scheduler.lastError,
              retryCount: data.scheduler.retryCount,
              nextRetryTime: data.scheduler.nextRetryTime,
            }));
          }
        }
        if (data.workerStatus) setWorkerStatus(data.workerStatus);
        if (data.workerDetails) setWorkerDetails(data.workerDetails);
      }
    } catch (e) {
      console.error('Error fetching WhatsApp status:', e);
    }
  };

  const fetchContacts = async () => {
    try {
      const res = await fetch('/api/whatsapp/contacts');
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data.contacts)) {
          setContacts(data.contacts);
          return data.contacts as ContactEntry[];
        }
      }
    } catch (e) {
      console.error('Error fetching contacts:', e);
    }
  };

  const handleResetWhatsapp = async () => {
    if (!confirm('Are you sure you want to reset the WhatsApp connection? This will wipe the active session and force the worker to restart and generate a new QR code.')) {
      return;
    }
    setIsResettingWhatsapp(true);
    try {
      const res = await fetch('/api/whatsapp/reset', {
        method: 'POST',
      });
      const data = await res.json();
      if (res.ok && data.success) {
        alert(data.message || 'WhatsApp session reset successfully. Please wait 10-15 seconds for a new QR code.');
        // Refetch status immediately
        fetchWhatsAppStatus();
      } else {
        alert(data.error || 'Failed to reset WhatsApp session.');
      }
    } catch (e) {
      console.error('Error resetting WhatsApp:', e);
      alert('An error occurred while resetting WhatsApp session.');
    } finally {
      setIsResettingWhatsapp(false);
    }
  };

  // Save Scheduler data to MongoDB
  const saveSchedulerDb = async (stateToSave: Partial<SchedulerState>) => {
    const atStart = ++revision.current;
    const res = await fetch('/api/whatsapp/status', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(stateToSave)
    });
    if (!res.ok) {
      const data = await res.json();
      throw new Error(data.error || 'Failed to save scheduler settings.');
    }
    if (revision.current === atStart) {
      revision.current++;
      if (stateToSave === schedulerState) setIsSchedulerDirty(false);
    }
  };

  // Save Scheduler configuration
  const saveSchedulerSettings = async () => {
    setIsSavingScheduler(true);
    try {
      if (schedulerState.isEnabled && !schedulerState.recipientId && !schedulerState.userRecipientId) {
        alert('Please select at least one recipient (Cook or Myself) before enabling the automated scheduler.');
        setIsSavingScheduler(false);
        return;
      }
      if (schedulerState.isEnabled) {
        const [hourStr, minStr] = schedulerState.targetTime.split(':');
        const hour = parseInt(hourStr);
        const minute = parseInt(minStr);
        const totalMinutes = hour * 60 + minute;

        const isMorning = totalMinutes >= 0 && totalMinutes <= 9 * 60 + 30;
        const isAfternoon = totalMinutes >= 14 * 60 && totalMinutes <= 23 * 60 + 59;

        if (!isMorning && !isAfternoon) {
          alert('Automated messages must be scheduled to send either in the morning (12:00 AM to 9:30 AM) for the same day, or after 2:00 PM (14:00 to 11:59 PM) today for the next day. Please update the send time.');
          setIsSavingScheduler(false);
          return;
        }
      }
      await saveSchedulerDb(schedulerState);
      alert('Scheduler settings saved successfully!');
    } catch (error) {
      alert(error instanceof Error ? error.message : 'Failed to save scheduler settings.');
    } finally {
      setIsSavingScheduler(false);
    }
  };

  // Trigger immediate test message delivery
  const handleSendTestMessage = async (type: 'myself' | 'cook') => {
    setTestSendStatus({ status: 'sending', message: `Triggering test send for ${type === 'myself' ? 'Myself' : 'Cook'}...` });
    try {
      // The worker builds the test from the saved config and scheduler, so
      // unsaved edits to either are saved first — after a single confirm.
      if (!(await ensureConfigSaved(isSchedulerDirtyRef.current))) {
        setTestSendStatus({ status: 'idle', message: '' });
        return;
      }

      // Save scheduler settings first to ensure the recipient JID is updated in the DB
      await saveSchedulerDb(schedulerState);

      const res = await fetch('/api/whatsapp/send-test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type })
      });
      const data = await res.json();
      if (res.ok) {
        setTestSendStatus({
          status: 'success',
          message: `Test for ${type === 'myself' ? 'Myself' : 'Cook'} triggered successfully! The background worker will generate and send the message shortly.`
        });
        setTimeout(() => setTestSendStatus({ status: 'idle', message: '' }), 5000);
      } else {
        throw new Error(data.error || 'Failed to trigger test send.');
      }
    } catch (e: any) {
      setTestSendStatus({ status: 'error', message: e.message || 'Error triggering test send.' });
    }
  };

  // WhatsApp Poll Loop
  useEffect(() => {
    if (isAuthenticated !== true) return;

    // eslint-disable-next-line react-hooks/set-state-in-effect
    fetchWhatsAppStatus();

    // Poll status every 5 seconds to track QR updates or ready state changes
    const interval = setInterval(() => {
      fetchWhatsAppStatus();
    }, 5000);

    return () => clearInterval(interval);
  }, [isAuthenticated, activeTab, currentView]);

  return {
    whatsappState,
    schedulerState,
    schedulerLoaded,
    setSchedulerState,
    isSchedulerDirty,
    setIsSchedulerDirty,
    contacts,
    isSavingScheduler,
    testSendStatus,
    workerStatus,
    workerDetails,
    isResettingWhatsapp,
    fetchWhatsAppStatus,
    fetchContacts,
    handleResetWhatsapp,
    updatePairing,
    saveSchedulerDb,
    saveSchedulerSettings,
    handleSendTestMessage
  };
}

export type WhatsAppHook = ReturnType<typeof useWhatsApp>;

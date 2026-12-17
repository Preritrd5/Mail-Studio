import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  Search,
  UserPlus,
  UploadCloud,
  Trash2,
  Play,
  Eye,
  ChevronLeft,
  ChevronRight,
  Users,
  ArrowUpDown,
  Clock,
  CheckCircle2,
  AlertTriangle,
  History,
  Edit3,
  RotateCcw,
} from 'lucide-react';
import { Card, CardHeader } from '../common/Card';
import { Button } from '../common/Button';
import { Badge } from '../common/Badge';
import { Input } from '../common/Input';
import { Select } from '../common/Select';
import { Modal } from '../common/Modal';
import { TableSkeleton, SyncStatusPill } from '../common/Loading';
import {
  queueService,
  QueueCampaign,
  QueueRecipient,
  EmailAttemptRecord,
} from '../../services/queueService';
import { useApp } from '../../context/AppContext';

interface CampaignRecipientsManagerProps {
  campaign: QueueCampaign;
  onCampaignUpdated: () => Promise<void> | void;
  onStartBulkMail?: () => void;
  onResolveOutcome?: (recipient: QueueRecipient) => void;
  syncVersion?: number;
}

export const CampaignRecipientsManager: React.FC<CampaignRecipientsManagerProps> = ({
  campaign,
  onCampaignUpdated,
  onStartBulkMail,
  onResolveOutcome,
  syncVersion = 0,
}) => {
  const { addToast } = useApp();
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [recipients, setRecipients] = useState<QueueRecipient[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [page, setPage] = useState<number>(1);
  const [limit] = useState<number>(25);
  const [total, setTotal] = useState<number>(0);
  const [totalPages, setTotalPages] = useState<number>(1);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [statusFilter, setStatusFilter] = useState<string>('all');
  const [sortBy, setSortBy] = useState<string>('created_at');
  const [sortOrder, setSortOrder] = useState<'asc' | 'desc'>('asc');

  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());

  // Add Recipient Modal
  const [isAddModalOpen, setIsAddModalOpen] = useState(false);
  const [newName, setNewName] = useState('');
  const [newEmail, setNewEmail] = useState('');
  const [isAdding, setIsAdding] = useState(false);

  // Import More state
  const [isImportingMore, setIsImportingMore] = useState(false);

  // Delete Confirmation Modal
  const [isDeleteModalOpen, setIsDeleteModalOpen] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);

  // Edit Recipient Modal
  const [editTarget, setEditTarget] = useState<{
    recipient: QueueRecipient;
    name: string;
    email: string;
    error?: string;
  } | null>(null);
  const [isSavingEdit, setIsSavingEdit] = useState(false);

  // Retry Failed Confirmation Modal
  const [isRetryFailedModalOpen, setIsRetryFailedModalOpen] = useState(false);
  const [isRetryingFailed, setIsRetryingFailed] = useState(false);

  // Recipient Details & Attempt History Modal
  const [detailTarget, setDetailTarget] = useState<{
    recipient: QueueRecipient;
    attempts: EmailAttemptRecord[];
  } | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);

  const isDailyLimitPaused = campaign.status === 'paused_daily_limit';
  const isClosed = campaign.status === 'completed' || campaign.status === 'cancelled';

  const fetchRecipients = useCallback(async () => {
    setLoading(true);
    try {
      const res = await queueService.listCampaignRecipients(campaign.id, {
        page,
        limit,
        search: searchQuery,
        status: statusFilter,
        sortBy,
        sortOrder,
      });
      setRecipients(res.recipients);
      setTotal(res.pagination.total);
      setTotalPages(res.pagination.totalPages);
    } catch (err: any) {
      addToast({
        type: 'error',
        title: 'Recipient Load Error',
        message: err?.message || 'Unable to load campaign recipients.',
      });
    } finally {
      setLoading(false);
    }
  }, [campaign.id, page, limit, searchQuery, statusFilter, sortBy, sortOrder, addToast]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void fetchRecipients();
    }, searchQuery.trim() ? 220 : 0);
    return () => window.clearTimeout(timer);
  }, [fetchRecipients, searchQuery, syncVersion]);

  // Reset pagination when switching campaign
  useEffect(() => {
    setPage(1);
    setSelectedIds(new Set());
  }, [campaign.id]);

  const eligibleSelectedIds = recipients
    .filter((r) => selectedIds.has(r.id) && r.status === 'pending' && (r.attempt_count || 0) === 0)
    .map((r) => r.id);

  const toggleSelectRow = (r: QueueRecipient) => {
    if (r.status !== 'pending' || (r.attempt_count || 0) > 0) return;
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(r.id)) next.delete(r.id);
      else next.add(r.id);
      return next;
    });
  };

  const toggleSelectAllOnPage = () => {
    const pageEligible = recipients.filter((r) => r.status === 'pending' && (r.attempt_count || 0) === 0);
    const allSelected = pageEligible.length > 0 && pageEligible.every((r) => selectedIds.has(r.id));
    setSelectedIds((prev) => {
      const next = new Set(prev);
      pageEligible.forEach((r) => {
        if (allSelected) next.delete(r.id);
        else next.add(r.id);
      });
      return next;
    });
  };

  const handleAddRecipient = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isAdding) return;
    setIsAdding(true);
    try {
      await queueService.addCampaignRecipient(campaign.id, {
        recipient_name: newName.trim(),
        recipient_email: newEmail.trim(),
      });
      addToast({
        type: 'success',
        title: 'Recipient Added',
        message: `Added ${newName.trim()} (${newEmail.trim()}) to "${campaign.campaign_name}".`,
      });
      setNewName('');
      setNewEmail('');
      setIsAddModalOpen(false);
      await fetchRecipients();
      await onCampaignUpdated();
    } catch (err: any) {
      addToast({
        type: 'error',
        title: 'Cannot Add Recipient',
        message: err?.message || 'Failed to add recipient.',
      });
    } finally {
      setIsAdding(false);
    }
  };

  const handleImportMoreFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    setIsImportingMore(true);
    try {
      const res = await queueService.importCampaignRecipients(campaign.id, file);
      addToast({
        type: 'success',
        title: 'Additional Recipients Imported',
        message: `Added ${res.added_count} new recipient(s). Skipped ${res.skipped_duplicate_count} duplicate(s) and ${res.invalid_count} invalid record(s).`,
      });
      await fetchRecipients();
      await onCampaignUpdated();
    } catch (err: any) {
      addToast({
        type: 'error',
        title: 'Import More Failed',
        message: err?.message || 'Could not import additional recipients.',
      });
    } finally {
      setIsImportingMore(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (isDeleting || selectedIds.size === 0) return;
    setIsDeleting(true);
    try {
      const res = await queueService.deleteCampaignRecipients(campaign.id, Array.from(selectedIds));
      addToast({
        type: 'info',
        title: res.action === 'cancelled' ? 'Pending Recipients Cancelled' : 'Recipients Removed',
        message: `${res.affected_count} pending recipient(s) ${res.action}. Historical sent/attempted records remain preserved.`,
      });
      setSelectedIds(new Set());
      setIsDeleteModalOpen(false);
      await fetchRecipients();
      await onCampaignUpdated();
    } catch (err: any) {
      addToast({
        type: 'error',
        title: 'Delete Failed',
        message: err?.message || 'Unable to remove selected recipients.',
      });
    } finally {
      setIsDeleting(false);
    }
  };

  const handleViewRecipientDetails = async (r: QueueRecipient) => {
    setLoadingDetail(true);
    setDetailTarget({ recipient: r, attempts: [] });
    try {
      const res = await queueService.getRecipientDetails(campaign.id, r.id);
      setDetailTarget(res);
    } catch (err: any) {
      addToast({
        type: 'error',
        title: 'Detail Error',
        message: err?.message || 'Failed to load recipient attempt history.',
      });
    } finally {
      setLoadingDetail(false);
    }
  };

  return (
    <Card>
      <CardHeader
        title="Campaign Recipient Management"
        subtitle={`Persistent recipient ledger for "${campaign.campaign_name}" (${total} matching record${total === 1 ? '' : 's'})`}
        action={
          <div className="flex flex-wrap items-center gap-2">
            {loading && <SyncStatusPill label="Refreshing..." />}
            <Badge variant="navy" size="sm">
              <Users size={11} className="mr-1 inline" />
              Total: {campaign.total_recipients}
            </Badge>
          </div>
        }
      />

      {/* Action Toolbar */}
      <div className="space-y-3 mb-4">
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              icon={<UserPlus size={14} />}
              disabled={isClosed}
              onClick={() => setIsAddModalOpen(true)}
            >
              Add Recipient
            </Button>

            <input
              ref={fileInputRef}
              type="file"
              accept=".csv,.xlsx,.xls"
              className="hidden"
              onChange={handleImportMoreFile}
            />
            <Button
              variant="outline"
              size="sm"
              isLoading={isImportingMore}
              loadingText="Importing..."
              icon={<UploadCloud size={14} />}
              disabled={isClosed || isImportingMore}
              onClick={() => fileInputRef.current?.click()}
            >
              Import More
            </Button>

            <Button
              variant="danger"
              size="sm"
              icon={<Trash2 size={14} />}
              disabled={selectedIds.size === 0 || isDeleting}
              onClick={() => setIsDeleteModalOpen(true)}
            >
              Delete Selected {eligibleSelectedIds.length > 0 ? `(${eligibleSelectedIds.length})` : selectedIds.size > 0 ? `(${selectedIds.size})` : ''}
            </Button>
          </div>

          {onStartBulkMail && ['draft', 'ready', 'paused'].includes(campaign.status) && campaign.pending_count > 0 && (
            <Button
              variant="gold"
              size="sm"
              icon={<Play size={14} />}
              onClick={onStartBulkMail}
              className="font-bold"
            >
              Send Bulk Emails
            </Button>
          )}
          {!isClosed && (campaign.failed_count || 0) > 0 && (
            <Button
              variant="outline"
              size="sm"
              icon={<RotateCcw size={14} />}
              onClick={() => setIsRetryFailedModalOpen(true)}
              className="text-amber-700 border-amber-300 hover:bg-amber-50"
            >
              Retry Failed ({campaign.failed_count})
            </Button>
          )}
        </div>

        {/* Search, Status Filter & Sort */}
        <div className="grid grid-cols-1 sm:grid-cols-12 gap-2.5">
          <div className="sm:col-span-5">
            <Input
              placeholder="Search by full name or email address..."
              value={searchQuery}
              onChange={(e) => {
                setSearchQuery(e.target.value);
                setPage(1);
              }}
              leftIcon={<Search size={15} />}
            />
          </div>

          <div className="sm:col-span-3">
            <Select
              aria-label="Filter recipients by status"
              value={statusFilter}
              onChange={(e) => {
                setStatusFilter(e.target.value);
                setPage(1);
              }}
            >
              <option value="all">All Statuses</option>
              <option value="pending">Pending</option>
              {isDailyLimitPaused && <option value="deferred">Scheduled — Waiting Reset</option>}
              <option value="sending">Transmitting</option>
              <option value="sent">Accepted by SMTP</option>
              <option value="failed">Failed / Rejected</option>
              <option value="outcome_unknown">Outcome Unknown</option>
              <option value="cancelled">Cancelled</option>
            </Select>
          </div>

          <div className="sm:col-span-4 flex items-center gap-2">
            <Select
              aria-label="Sort recipients"
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value)}
            >
              <option value="created_at">Order Added</option>
              <option value="recipient_name">Full Name</option>
              <option value="recipient_email">Email Address</option>
              <option value="status">Status</option>
              <option value="attempt_count">Attempts</option>
              <option value="sent_at">Last Attempt</option>
            </Select>
            <Button
              variant="outline"
              size="sm"
              icon={<ArrowUpDown size={14} />}
              onClick={() => setSortOrder((prev) => (prev === 'asc' ? 'desc' : 'asc'))}
              title={`Sort direction: ${sortOrder === 'asc' ? 'Ascending' : 'Descending'}`}
            >
              {sortOrder === 'asc' ? 'Asc' : 'Desc'}
            </Button>
          </div>
        </div>
      </div>

      {/* Paginated Recipient Table */}
      <div className="overflow-x-auto -mx-4 sm:-mx-5">
        <table className="w-full text-left text-xs">
          <thead className="bg-[#F8FAFC] text-[#64748B] font-semibold border-y border-[#CBD5E1] uppercase tracking-wider text-[11px]">
            <tr>
              <th className="py-2.5 px-4 w-10 text-center">
                <input
                  type="checkbox"
                  aria-label="Select all eligible pending recipients on page"
                  onChange={toggleSelectAllOnPage}
                  checked={
                    recipients.some((r) => r.status === 'pending' && (r.attempt_count || 0) === 0) &&
                    recipients
                      .filter((r) => r.status === 'pending' && (r.attempt_count || 0) === 0)
                      .every((r) => selectedIds.has(r.id))
                  }
                  className="w-4 h-4 rounded border-[#CBD5E1] accent-[#1456AD] cursor-pointer"
                />
              </th>
              <th className="py-2.5 px-3">S.No</th>
              <th className="py-2.5 px-3">Full Name</th>
              <th className="py-2.5 px-3">Email Address</th>
              <th className="py-2.5 px-3">Status</th>
              <th className="py-2.5 px-3">Attempts</th>
              <th className="py-2.5 px-3">Last Attempt</th>
              <th className="py-2.5 px-4 text-right">Action</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[#CBD5E1]">
            {loading ? (
              <TableSkeleton rows={6} columns={8} asTableRows />
            ) : recipients.length === 0 ? (
              <tr>
                <td colSpan={8} className="py-10 text-center text-[#64748B]">
                  No recipients match the current search or status filter.
                </td>
              </tr>
            ) : (
              recipients.map((item, idx) => {
                const serial = (page - 1) * limit + idx + 1;
                const canDelete = item.status === 'pending' && (item.attempt_count || 0) === 0;
                const isDeferred = item.status === 'pending' && isDailyLimitPaused;
                const lastAttemptTs = item.sent_at || item.claimed_at || null;

                return (
                  <tr
                    key={item.id}
                    className={`hover:bg-[#F8FAFC]/80 transition-colors ${
                      item.status === 'sending' ? 'bg-[#EBF3FC]/60 font-medium' : ''
                    }`}
                  >
                    <td className="py-2.5 px-4 text-center">
                      <input
                        type="checkbox"
                        checked={selectedIds.has(item.id)}
                        disabled={!canDelete}
                        onChange={() => toggleSelectRow(item)}
                        title={
                          canDelete
                            ? 'Select pending recipient'
                            : 'Sent or attempted recipients retain permanent audit records'
                        }
                        aria-label={`Select ${item.recipient_name}`}
                        className="w-4 h-4 rounded border-[#CBD5E1] accent-[#1456AD] cursor-pointer disabled:opacity-30 disabled:cursor-not-allowed"
                      />
                    </td>
                    <td className="py-2.5 px-3 font-mono text-[11px] text-[#64748B]">{serial}</td>
                    <td className="py-2.5 px-3 font-semibold text-[#172E58]">{item.recipient_name}</td>
                    <td className="py-2.5 px-3 font-mono text-[11px] text-[#1E293B]">{item.recipient_email}</td>
                    <td className="py-2.5 px-3">
                      {item.status === 'sent' && (
                        <Badge variant="success" size="sm" dot>Accepted by SMTP</Badge>
                      )}
                      {item.status === 'sending' && (
                        <Badge variant="info" size="sm" dot>Sending</Badge>
                      )}
                      {item.status === 'pending' && !isDeferred && (
                        <Badge variant="neutral" size="sm" dot>Pending</Badge>
                      )}
                      {isDeferred && (
                        <Badge variant="warning" size="sm" dot>Scheduled — Waiting Reset</Badge>
                      )}
                      {item.status === 'failed' && (
                        <Badge variant="error" size="sm" dot>Failed</Badge>
                      )}
                      {item.status === 'outcome_unknown' && (
                        <Badge variant="warning" size="sm" dot>Outcome Unknown</Badge>
                      )}
                      {item.status === 'cancelled' && (
                        <Badge variant="neutral" size="sm" dot>Cancelled</Badge>
                      )}
                    </td>
                    <td className="py-2.5 px-3 font-mono text-[#64748B]">{item.attempt_count || 0}</td>
                    <td className="py-2.5 px-3 text-[11px] text-[#64748B]">
                      {lastAttemptTs ? new Date(lastAttemptTs).toLocaleString() : '—'}
                    </td>
                    <td className="py-2.5 px-4 text-right">
                      <div className="inline-flex items-center gap-1.5">
                        {item.status === 'outcome_unknown' && onResolveOutcome && (
                          <Button
                            variant="gold"
                            size="sm"
                            onClick={() => onResolveOutcome(item)}
                            className="text-[11px] font-bold"
                          >
                            Resolve
                          </Button>
                        )}
                        {item.status === 'pending' && (item.attempt_count || 0) === 0 && !isClosed && (
                          <Button
                            variant="outline"
                            size="sm"
                            icon={<Edit3 size={13} />}
                            onClick={() =>
                              setEditTarget({
                                recipient: item,
                                name: item.recipient_name,
                                email: item.recipient_email,
                              })
                            }
                          >
                            Edit
                          </Button>
                        )}
                        <Button
                          variant="outline"
                          size="sm"
                          icon={<Eye size={13} />}
                          onClick={() => void handleViewRecipientDetails(item)}
                        >
                          Details
                        </Button>
                      </div>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {/* Pagination Footer */}
      <div className="flex flex-col sm:flex-row items-center justify-between pt-4 mt-2 border-t border-[#CBD5E1] text-xs text-[#64748B] gap-3">
        <span>
          Showing <strong>{recipients.length > 0 ? (page - 1) * limit + 1 : 0}</strong> to{' '}
          <strong>{Math.min(page * limit, total)}</strong> of <strong>{total}</strong> recipients
        </span>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={page <= 1 || loading}
            onClick={() => setPage((p) => Math.max(1, p - 1))}
            className="w-8 h-8 rounded-lg border border-[#CBD5E1] flex items-center justify-center hover:bg-[#F4F6FA] disabled:opacity-40 cursor-pointer"
            aria-label="Previous recipients page"
          >
            <ChevronLeft size={15} />
          </button>
          <span className="px-2.5 font-semibold text-[#172E58]">
            Page {page} of {totalPages}
          </span>
          <button
            type="button"
            disabled={page >= totalPages || loading}
            onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
            className="w-8 h-8 rounded-lg border border-[#CBD5E1] flex items-center justify-center hover:bg-[#F4F6FA] disabled:opacity-40 cursor-pointer"
            aria-label="Next recipients page"
          >
            <ChevronRight size={15} />
          </button>
        </div>
      </div>

      {/* Modal: Add Single Recipient (Strictly Full Name + Email Address) */}
      <Modal
        isOpen={isAddModalOpen}
        onClose={() => !isAdding && setIsAddModalOpen(false)}
        title="Add Campaign Recipient"
        subtitle="Provide Full Name and Email Address only"
        maxWidth="sm"
      >
        <form onSubmit={handleAddRecipient} className="space-y-4">
          <Input
            label="Full Name"
            placeholder="e.g. Adarsh Kumar"
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            required
          />
          <Input
            label="Email Address"
            type="email"
            placeholder="e.g. adarsh@example.com"
            value={newEmail}
            onChange={(e) => setNewEmail(e.target.value)}
            required
          />
          <div className="flex justify-end gap-2 pt-2">
            <Button variant="outline" size="md" type="button" disabled={isAdding} onClick={() => setIsAddModalOpen(false)}>
              Cancel
            </Button>
            <Button variant="primary" size="md" type="submit" isLoading={isAdding} loadingText="Adding...">
              Add Recipient
            </Button>
          </div>
        </form>
      </Modal>

      {/* Modal: Confirm Deletion / Cancellation */}
      <Modal
        isOpen={isDeleteModalOpen}
        onClose={() => !isDeleting && setIsDeleteModalOpen(false)}
        title={['running', 'queued'].includes(campaign.status) ? 'Cancel Selected Pending Recipients' : 'Confirm Recipient Removal'}
        subtitle="Audit integrity is strictly preserved for sent and attempted records"
        maxWidth="md"
        footer={
          <div className="flex justify-end gap-2 w-full">
            <Button variant="outline" size="md" disabled={isDeleting} onClick={() => setIsDeleteModalOpen(false)}>
              Keep Recipients
            </Button>
            <Button variant="danger" size="md" isLoading={isDeleting} loadingText="Updating..." onClick={handleConfirmDelete}>
              {['running', 'queued'].includes(campaign.status) ? 'Cancel Selected' : 'Delete Selected'}
            </Button>
          </div>
        }
      >
        <div className="space-y-2 text-xs text-[#1E293B]">
          <p>
            You are about to {['running', 'queued'].includes(campaign.status) ? 'exclude/cancel' : 'permanently remove'}{' '}
            <strong>{selectedIds.size}</strong> selected pending recipient(s) from <strong>{campaign.campaign_name}</strong>.
          </p>
          <p className="text-[#64748B]">
            Recipients that have already been accepted by SMTP or have prior delivery attempts cannot be deleted so campaign counters and email activity history remain intact.
          </p>
        </div>
      </Modal>

      {/* Modal: Recipient Validation & Sending History */}
      <Modal
        isOpen={Boolean(detailTarget)}
        onClose={() => setDetailTarget(null)}
        title={detailTarget ? `Recipient Details: ${detailTarget.recipient.recipient_name}` : 'Recipient Details'}
        subtitle={detailTarget?.recipient.recipient_email}
        maxWidth="lg"
      >
        {detailTarget && (
          <div className="space-y-4 text-xs text-[#1E293B]">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 p-3.5 rounded-xl bg-[#F8FAFC] border border-[#CBD5E1]">
              <div>
                <span className="text-[#64748B] block text-[11px]">Full Name</span>
                <strong className="text-[#172E58]">{detailTarget.recipient.recipient_name}</strong>
              </div>
              <div>
                <span className="text-[#64748B] block text-[11px]">Email Address</span>
                <strong className="font-mono">{detailTarget.recipient.recipient_email}</strong>
              </div>
              <div>
                <span className="text-[#64748B] block text-[11px]">Current Status</span>
                <strong className="uppercase">{detailTarget.recipient.status}</strong>
              </div>
              <div>
                <span className="text-[#64748B] block text-[11px]">Attempt Count</span>
                <strong>{detailTarget.recipient.attempt_count || 0}</strong>
              </div>
              {detailTarget.recipient.failure_reason && (
                <div className="sm:col-span-2 text-rose-700 bg-rose-50 border border-rose-200 rounded-lg p-2.5">
                  <strong>Failure / Notice:</strong> {detailTarget.recipient.failure_reason}
                </div>
              )}
              {detailTarget.recipient.deferred_reason && (
                <div className="sm:col-span-2 text-amber-800 bg-amber-50 border border-amber-200 rounded-lg p-2.5 flex items-start gap-2">
                  <Clock size={14} className="shrink-0 mt-0.5" />
                  <span><strong>Quota Deferral:</strong> {detailTarget.recipient.deferred_reason}</span>
                </div>
              )}
            </div>

            <div>
              <h4 className="font-bold text-[#172E58] mb-2 flex items-center gap-1.5">
                <History size={14} className="text-[#1456AD]" />
                Sending Attempt History ({detailTarget.attempts.length})
              </h4>
              {loadingDetail ? (
                <SyncStatusPill label="Loading attempt logs..." />
              ) : detailTarget.attempts.length === 0 ? (
                <p className="text-[#64748B] italic p-3 bg-slate-50 rounded-lg border border-[#CBD5E1]">
                  No SMTP attempts executed yet for this recipient.
                </p>
              ) : (
                <div className="space-y-2 max-h-60 overflow-y-auto">
                  {detailTarget.attempts.map((att) => (
                    <div key={att.id} className="p-3 rounded-lg border border-[#CBD5E1] bg-white space-y-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-bold text-[#172E58]">
                          Attempt #{att.attempt_number} — {att.status.toUpperCase()}
                        </span>
                        <span className="text-[11px] font-mono text-[#64748B]">
                          {new Date(att.started_at).toLocaleString()}
                        </span>
                      </div>
                      <div className="text-[11px] text-[#64748B] flex flex-wrap gap-3">
                        <span>Worker: {att.worker_id || 'system'}</span>
                        {typeof att.smtp_duration_ms === 'number' && <span>SMTP: {att.smtp_duration_ms}ms</span>}
                        {typeof att.total_duration_ms === 'number' && <span>Total: {att.total_duration_ms}ms</span>}
                      </div>
                      {att.smtp_message_id && (
                        <div className="text-[11px] text-emerald-700 flex items-center gap-1 font-mono">
                          <CheckCircle2 size={12} /> {att.smtp_message_id}
                        </div>
                      )}
                      {att.failure_reason && (
                        <div className="text-[11px] text-rose-700 flex items-start gap-1">
                          <AlertTriangle size={12} className="shrink-0 mt-0.5" /> {att.failure_reason}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
      </Modal>

      {/* Edit Recipient Modal */}
      <Modal
        isOpen={Boolean(editTarget)}
        onClose={() => !isSavingEdit && setEditTarget(null)}
        title="Edit Pending Recipient"
        subtitle="Update recipient Full Name or Email Address before sending starts"
        maxWidth="md"
        footer={
          <div className="flex items-center justify-end gap-2 w-full">
            <Button variant="outline" size="sm" disabled={isSavingEdit} onClick={() => setEditTarget(null)}>
              Cancel
            </Button>
            <Button
              variant="primary"
              size="sm"
              isLoading={isSavingEdit}
              onClick={async () => {
                if (!editTarget || isSavingEdit) return;
                const name = editTarget.name.trim();
                const email = editTarget.email.trim().toLowerCase();
                if (!name) {
                  setEditTarget((prev) => (prev ? { ...prev, error: 'Full Name is required.' } : null));
                  return;
                }
                if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
                  setEditTarget((prev) => (prev ? { ...prev, error: 'Valid email address is required.' } : null));
                  return;
                }
                setIsSavingEdit(true);
                try {
                  await queueService.updateCampaignRecipient(campaign.id, editTarget.recipient.id, {
                    recipient_name: name,
                    recipient_email: email,
                  });
                  addToast({
                    type: 'success',
                    title: 'Recipient Updated',
                    message: `Updated ${name} <${email}>.`,
                  });
                  setEditTarget(null);
                  await fetchRecipients();
                  await onCampaignUpdated();
                } catch (err: any) {
                  setEditTarget((prev) =>
                    prev ? { ...prev, error: err?.message || 'Could not update recipient.' } : null
                  );
                } finally {
                  setIsSavingEdit(false);
                }
              }}
            >
              Save Changes
            </Button>
          </div>
        }
      >
        {editTarget && (
          <div className="space-y-3">
            <Input
              label="Full Name"
              value={editTarget.name}
              onChange={(e) =>
                setEditTarget((prev) => (prev ? { ...prev, name: e.target.value, error: undefined } : null))
              }
            />
            <Input
              label="Email Address"
              type="email"
              value={editTarget.email}
              onChange={(e) =>
                setEditTarget((prev) => (prev ? { ...prev, email: e.target.value, error: undefined } : null))
              }
            />
            {editTarget.error && <p className="text-xs text-rose-600 font-medium">{editTarget.error}</p>}
          </div>
        )}
      </Modal>

      {/* Retry Failed Recipients Confirmation Modal */}
      <Modal
        isOpen={isRetryFailedModalOpen}
        onClose={() => !isRetryingFailed && setIsRetryFailedModalOpen(false)}
        title="Retry Failed Recipients"
        subtitle={`Re-queue ${campaign.failed_count || 0} explicit failed recipient(s) while preserving sent and outcome-unknown records`}
        maxWidth="sm"
        footer={
          <div className="flex items-center justify-end gap-2 w-full">
            <Button
              variant="outline"
              size="sm"
              disabled={isRetryingFailed}
              onClick={() => setIsRetryFailedModalOpen(false)}
            >
              Cancel
            </Button>
            <Button
              variant="gold"
              size="sm"
              icon={<RotateCcw size={14} />}
              isLoading={isRetryingFailed}
              onClick={async () => {
                if (isRetryingFailed) return;
                setIsRetryingFailed(true);
                try {
                  const res = await queueService.retryFailedCampaignRecipients(campaign.id);
                  addToast({
                    type: 'success',
                    title: 'Failed Recipients Re-queued',
                    message: `Re-queued ${res.requeued_count} explicit failure(s) for sequential retry.`,
                  });
                  setIsRetryFailedModalOpen(false);
                  await fetchRecipients();
                  await onCampaignUpdated();
                } catch (err: any) {
                  addToast({
                    type: 'error',
                    title: 'Retry Failed',
                    message: err?.message || 'Could not re-queue failed recipients.',
                  });
                } finally {
                  setIsRetryingFailed(false);
                }
              }}
            >
              Confirm Re-queue ({campaign.failed_count || 0})
            </Button>
          </div>
        }
      >
        <p className="text-xs text-[#1E293B] leading-relaxed">
          Only recipients marked explicitly as <strong>Failed</strong> will return to <code>Pending</code> status.
          Accepted (<code>Sent</code>) and <code>Outcome Unknown</code> records remain untouched for duplicate protection.
        </p>
      </Modal>
    </Card>
  );
};

import React, { useState, useEffect, useRef, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import { 
  UploadCloud, 
  FileSpreadsheet, 
  CheckCircle2, 
  AlertCircle, 
  Copy, 
  Download, 
  ArrowRight, 
  ArrowLeft,
  Filter, 
  Search, 
  Trash2, 
  CheckSquare, 
  Square, 
  RefreshCw, 
  Info,
  ShieldCheck,
  AlertTriangle,
  Layers,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  Sparkles,
  Database,
  Edit3,
  FileCode2,
  FileText,
  Play,
  Users,
  Eye,
  Clock,
  UserPlus,
  Upload,
  Send
} from 'lucide-react';
import { Card, CardHeader } from '../components/common/Card';
import { Button } from '../components/common/Button';
import { Badge } from '../components/common/Badge';
import { Input } from '../components/common/Input';
import { Modal } from '../components/common/Modal';
import { StateNotice } from '../components/common/StateNotice';
import { EmailPreviewFrame } from '../components/common/EmailPreviewFrame';
import { BlockBasedEditor } from '../components/templates/BlockBasedEditor';
import { TableSkeleton, ProgressIndicator, SyncStatusPill } from '../components/common/Loading';
import { useApp } from '../context/AppContext';
import { useAuth } from '../context/AuthContext';
import { ExportService } from '../services/exportService';
import { ImportService } from '../services/importService';
import { renderBlocksToHtml, renderBlocksToText } from '../services/templateHtmlGenerator';
import { parseHtmlToBlocks } from '../services/templateHtmlParser';
import { IndexedDbDraftStore } from '../services/indexedDbDraftStore';
import { 
  ImportBatchRecord, 
  ImportBatchRowRecord, 
  ImportValidationStatus,
  EmailBlock
} from '../types';

const STORAGE_ACTIVE_BATCH_KEY = 'snpsunexus_active_import_batch_id';

function formatBulkEta(recipientCount: number): string {
  if (!recipientCount || recipientCount <= 0) return '0s';
  // ~5s mandatory wait between completions + ~350ms pooled SMTP
  const totalSec = Math.max(0, Math.round(recipientCount * 5.35 - 5));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hrs > 0) return `~${hrs}h ${mins}m`;
  if (mins > 0) return `~${mins}m ${secs}s`;
  return `~${secs}s`;
}

function personalizePreviewValue(
  raw: string,
  sampleName: string,
  sampleEmail: string,
  campaignTitle: string
): string {
  return String(raw || '')
    .replace(/\{\{\s*recipient_name\s*\}\}/gi, sampleName || 'Recipient')
    .replace(/\{\{\s*recipient_email\s*\}\}/gi, sampleEmail || 'recipient@example.com')
    .replace(/\{\{\s*campaign_name\s*\}\}/gi, campaignTitle || 'SNPSUNEXUS Campaign')
    .replace(/\{\{\s*organization_name\s*\}\}/gi, 'SNPSUNEXUS')
    .replace(/\{\{\s*brand_name\s*\}\}/gi, 'SNPSUNEXUS')
    .replace(/\{\{\s*institution_name\s*\}\}/gi, 'SNPSUNEXUS')
    .replace(/\{\{\s*current_year\s*\}\}/gi, String(new Date().getFullYear()))
    .replace(/\{\{\s*system_date\s*\}\}/gi, new Date().toISOString().split('T')[0]);
}

const BULK_IMPORT_SUPPORTED_KEYS = new Set([
  'recipient_name',
  'recipient_email',
  'institution_name',
  'current_year',
  'campaign_name',
  'organization_name',
  'brand_name',
  'system_date',
  'unsubscribe_link',
]);

function extractUnavailableTemplatePlaceholders(template: {
  subject?: string;
  html_content?: string;
  text_content?: string;
  variables?: string[];
} | null): string[] {
  if (!template) return [];
  const textPool = [
    template.subject || '',
    template.html_content || '',
    template.text_content || '',
  ].join('\n');

  const foundTokens = new Set<string>();
  const regex = /\{\{([a-zA-Z0-9_]+)\}\}/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(textPool)) !== null) {
    foundTokens.add(`{{${match[1]}}}`);
  }
  if (Array.isArray(template.variables)) {
    template.variables.forEach((v) => {
      if (v) foundTokens.add(v.startsWith('{{') ? v : `{{${v}}}`);
    });
  }

  return Array.from(foundTokens).filter((token) => {
    const key = token.replace(/^\{\{|\}\}$/g, '').trim().toLowerCase();
    return !BULK_IMPORT_SUPPORTED_KEYS.has(key);
  });
}

export const BulkImportView: React.FC = () => {
  const {
    templates,
    templateLoadState,
    refreshTemplates,
    navigateTo,
    addToast,
    refreshQueueBadge,
    triggerImmediateQueueStep,
  } = useApp();
  const { user, isLoading: isAuthLoading } = useAuth();
  const navigate = useNavigate();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const appendFileInputRef = useRef<HTMLInputElement>(null);

  // Active step (1 to 6)
  const [currentStep, setCurrentStep] = useState<number>(1);

  // File & Batch state
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [isDragOver, setIsDragOver] = useState<boolean>(false);
  const [isUploading, setIsUploading] = useState<boolean>(false);
  const [uploadProgress, setUploadProgress] = useState<number>(0);
  const [uploadPhase, setUploadPhase] = useState<'uploading' | 'processing'>('uploading');
  const [isResetting, setIsResetting] = useState<boolean>(false);
  const [activeBatch, setActiveBatch] = useState<ImportBatchRecord | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const uploadAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      uploadAbortRef.current?.abort();
    };
  }, []);

  // Step 2: Mapping Configuration State
  const [mappingState, setMappingState] = useState<{
    worksheetName: string;
    headerRow: number;
    emailColumn: string;
    nameColumn: string;
  }>({
    worksheetName: '',
    headerRow: 1,
    emailColumn: '',
    nameColumn: '',
  });
  const [isUpdatingMapping, setIsUpdatingMapping] = useState<boolean>(false);

  // Step 4: Staging Rows Table State
  const [stagedRows, setStagedRows] = useState<ImportBatchRowRecord[]>([]);
  const [isLoadingRows, setIsLoadingRows] = useState<boolean>(false);
  const [rowsPagination, setRowsPagination] = useState<{
    page: number;
    limit: number;
    total: number;
    pages: number;
  }>({ page: 1, limit: 20, total: 0, pages: 1 });
  const [statusFilter, setStatusFilter] = useState<'all' | ImportValidationStatus>('all');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [debouncedSearchQuery, setDebouncedSearchQuery] = useState<string>('');
  const [isUpdatingSelection, setIsUpdatingSelection] = useState<boolean>(false);
  const [markedDeleteIds, setMarkedDeleteIds] = useState<string[]>([]);
  const [isMutatingRows, setIsMutatingRows] = useState<boolean>(false);
  const [isAppendingFile, setIsAppendingFile] = useState<boolean>(false);
  const [recipientModal, setRecipientModal] = useState<{
    isOpen: boolean;
    mode: 'add' | 'edit';
    rowId?: string;
    name: string;
    email: string;
    error?: string;
  }>({
    isOpen: false,
    mode: 'add',
    name: '',
    email: '',
  });
  const [deleteConfirm, setDeleteConfirm] = useState<{
    isOpen: boolean;
    mode: 'single' | 'selected' | 'clear';
    row?: ImportBatchRowRecord;
  }>({
    isOpen: false,
    mode: 'single',
  });

  // Step 5: Campaign Staging Configuration & Editable Content
  const [campaignTitle, setCampaignTitle] = useState<string>('Recipient Notification Campaign');
  const [selectedTemplateId, setSelectedTemplateId] = useState<string>('');
  const [campaignSubject, setCampaignSubject] = useState<string>('');
  const [campaignHtml, setCampaignHtml] = useState<string>('');
  const [campaignText, setCampaignText] = useState<string>('');
  const [campaignBlocks, setCampaignBlocks] = useState<EmailBlock[]>([]);
  const [contentEditorMode, setContentEditorMode] = useState<'blocks' | 'html' | 'text'>('blocks');
  const [hasCustomEdits, setHasCustomEdits] = useState<boolean>(false);
  const [draftRestored, setDraftRestored] = useState<boolean>(false);

  // Step 6: Confirmation & Commit
  const [isConfirmationModalOpen, setIsConfirmationModalOpen] = useState<boolean>(false);
  const [isCommitting, setIsCommitting] = useState<boolean>(false);
  const [commitActionMode, setCommitActionMode] = useState<'ready' | 'start'>('ready');
  const [committedResult, setCommittedResult] = useState<{
    campaign_id: string;
    recipients_count: number;
    idempotent_replay: boolean;
    startedImmediately?: boolean;
  } | null>(null);

  // Active templates (excluding archived)
  const activeTemplates = useMemo(() => {
    return templates.filter((t) => t.is_active !== false && !t.archived_at);
  }, [templates]);

  // Set or synchronize selected template if none or previously selected template was deleted
  useEffect(() => {
    const stillExists = activeTemplates.some((t) => t.id === selectedTemplateId);
    if (!selectedTemplateId && activeTemplates.length > 0 && !hasCustomEdits) {
      setSelectedTemplateId(activeTemplates[0].id);
    } else if (selectedTemplateId && !stillExists && activeTemplates.length > 0 && selectedTemplateId !== 'custom') {
      setSelectedTemplateId(activeTemplates[0].id);
    } else if (selectedTemplateId && selectedTemplateId !== 'custom' && activeTemplates.length === 0) {
      setSelectedTemplateId('custom');
    }
  }, [activeTemplates, selectedTemplateId, hasCustomEdits]);

  // Selected template object
  const selectedTemplate = useMemo(() => {
    if (selectedTemplateId === 'custom') return null;
    return activeTemplates.find((t) => t.id === selectedTemplateId) || null;
  }, [activeTemplates, selectedTemplateId]);

  // Sync template content into editable Step 5 fields when admin picks a template cleanly
  const applyTemplateToCampaignEditor = (tpl: typeof selectedTemplate) => {
    if (!tpl) return;
    const html = tpl.html_content || (tpl.contentPreview ? `<p>${tpl.contentPreview}</p>` : '');
    const text = tpl.text_content || tpl.contentPreview || '';
    setCampaignSubject(tpl.subject || 'SNPSUNEXUS Notification');
    setCampaignHtml(html);
    setCampaignText(text);
    setCampaignBlocks(parseHtmlToBlocks(html).blocks || []);
    setHasCustomEdits(false);
  };

  useEffect(() => {
    if (selectedTemplate && !hasCustomEdits && !campaignHtml && !campaignSubject) {
      applyTemplateToCampaignEditor(selectedTemplate);
    }
  }, [selectedTemplate, hasCustomEdits, campaignHtml, campaignSubject]);

  // Restore locally persisted campaign content draft per batch & account
  useEffect(() => {
    if (!user?.id || !activeBatch?.id) return;
    let active = true;
    const draftKey = `bulk_campaign_content_${activeBatch.id}`;
    IndexedDbDraftStore.loadDraft<{
      campaignTitle: string;
      selectedTemplateId: string;
      campaignSubject: string;
      campaignHtml: string;
      campaignText: string;
      hasCustomEdits: boolean;
    }>(user.id, draftKey).then((saved) => {
      if (!active || !saved?.value) return;
      const v = saved.value;
      setCampaignTitle(v.campaignTitle || 'Recipient Notification Campaign');
      if (v.selectedTemplateId) setSelectedTemplateId(v.selectedTemplateId);
      setCampaignSubject(v.campaignSubject || '');
      setCampaignHtml(v.campaignHtml || '');
      setCampaignText(v.campaignText || '');
      if (v.campaignHtml) {
        setCampaignBlocks(parseHtmlToBlocks(v.campaignHtml).blocks || []);
      }
      setHasCustomEdits(Boolean(v.hasCustomEdits));
      setDraftRestored(true);
    });
    return () => {
      active = false;
    };
  }, [user?.id, activeBatch?.id]);

  // Auto-save campaign staging edits to IndexedDB (TTL 7 days, cleared on logout/commit)
  useEffect(() => {
    if (!user?.id || !activeBatch?.id || committedResult) return;
    const timer = window.setTimeout(() => {
      const draftKey = `bulk_campaign_content_${activeBatch.id}`;
      void IndexedDbDraftStore.saveDraft(user.id, draftKey, {
        campaignTitle,
        selectedTemplateId,
        campaignSubject,
        campaignHtml,
        campaignText,
        hasCustomEdits,
      });
    }, 450);
    return () => window.clearTimeout(timer);
  }, [user?.id, activeBatch?.id, committedResult, campaignTitle, selectedTemplateId, campaignSubject, campaignHtml, campaignText, hasCustomEdits]);

  // Detect placeholders in edited campaign content that are not supplied by the 2-column import schema
  const unavailableTemplatePlaceholders = useMemo(() => {
    return extractUnavailableTemplatePlaceholders({
      subject: campaignSubject || selectedTemplate?.subject,
      html_content: campaignHtml || selectedTemplate?.html_content,
      text_content: campaignText || selectedTemplate?.text_content,
    });
  }, [campaignSubject, campaignHtml, campaignText, selectedTemplate]);

  // Sample recipient from staged rows for live personalized preview
  const samplePreviewRecipient = useMemo(() => {
    const picked =
      stagedRows.find((r) => r.is_selected && r.validation_status === 'valid') ||
      stagedRows[0];
    return {
      name: picked?.recipient_name || 'Priya Sharma',
      email: picked?.recipient_email || 'recipient@example.com',
    };
  }, [stagedRows]);

  const livePersonalizedSubject = useMemo(() => {
    return personalizePreviewValue(
      campaignSubject || selectedTemplate?.subject || '',
      samplePreviewRecipient.name,
      samplePreviewRecipient.email,
      campaignTitle
    );
  }, [campaignSubject, selectedTemplate?.subject, samplePreviewRecipient, campaignTitle]);

  const livePersonalizedHtml = useMemo(() => {
    return personalizePreviewValue(
      campaignHtml || selectedTemplate?.html_content || '',
      samplePreviewRecipient.name,
      samplePreviewRecipient.email,
      campaignTitle
    );
  }, [campaignHtml, selectedTemplate?.html_content, samplePreviewRecipient, campaignTitle]);

  // Extra columns detected beyond mapped Name & Email columns
  const liveIgnoredColumns = useMemo(() => {
    const headers = activeBatch?.headers || [];
    if (headers.length === 0) {
      return activeBatch?.ignored_columns || [];
    }
    const mapped = new Set([mappingState.emailColumn, mappingState.nameColumn].filter(Boolean));
    return headers.filter((h) => h && !mapped.has(h));
  }, [activeBatch?.headers, activeBatch?.ignored_columns, mappingState.emailColumn, mappingState.nameColumn]);

  // Check and restore active import batch on mount only when authenticated
  useEffect(() => {
    if (isAuthLoading) return;
    if (!user) {
      localStorage.removeItem(STORAGE_ACTIVE_BATCH_KEY);
      setActiveBatch(null);
      setCurrentStep(1);
      return;
    }

    const savedBatchId = localStorage.getItem(STORAGE_ACTIVE_BATCH_KEY);
    if (savedBatchId) {
      ImportService.getBatch(savedBatchId).then((res) => {
        if (res.success && res.batch && res.batch.status !== 'Committed' && res.batch.status !== 'Cancelled') {
          setActiveBatch(res.batch);
          setMappingState({
            worksheetName: res.batch.worksheet_name || '',
            headerRow: res.batch.header_row || 1,
            emailColumn: res.batch.mapping_config?.emailColumn || '',
            nameColumn: res.batch.mapping_config?.nameColumn || '',
          });
          setCurrentStep(3); // Resume at validation summary
        } else {
          localStorage.removeItem(STORAGE_ACTIVE_BATCH_KEY);
        }
      });
    }
  }, [isAuthLoading, user?.id]);

  // Fetch staging rows when activeBatch, pagination, filter, or search changes
  const fetchStagedRows = async (page = 1, status = statusFilter, search = searchQuery) => {
    if (!activeBatch?.id) return;
    setIsLoadingRows(true);
    try {
      const res = await ImportService.getBatchRows(activeBatch.id, {
        page,
        limit: rowsPagination.limit,
        status,
        search,
      });

      if (res.success) {
        setStagedRows(res.rows);
        setRowsPagination(res.pagination);
      }
    } catch (err: any) {
      console.warn('Error fetching staged rows:', err.message);
    } finally {
      setIsLoadingRows(false);
    }
  };

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedSearchQuery((prev) => {
        if (prev !== searchQuery) {
          setRowsPagination((p) => (p.page === 1 ? p : { ...p, page: 1 }));
        }
        return searchQuery;
      });
    }, 250);
    return () => window.clearTimeout(timer);
  }, [searchQuery]);

  useEffect(() => {
    if (activeBatch?.id && (currentStep === 4 || currentStep === 3)) {
      fetchStagedRows(rowsPagination.page, statusFilter, debouncedSearchQuery);
    }
  }, [activeBatch?.id, currentStep, rowsPagination.page, statusFilter, debouncedSearchQuery]);

  // Step 1: Handle File Selection & Upload
  const handleFileChosen = (file: File) => {
    setUploadError(null);
    setSelectedFile(file);
  };

  const handleStartUpload = async () => {
    if (!selectedFile || isUploading) return;

    uploadAbortRef.current?.abort();
    const controller = new AbortController();
    uploadAbortRef.current = controller;

    setIsUploading(true);
    setUploadProgress(5);
    setUploadPhase('uploading');
    setUploadError(null);

    try {
      const res = await ImportService.uploadFile(selectedFile, {
        signal: controller.signal,
        onProgress: (pct, phase) => {
          setUploadProgress(pct);
          setUploadPhase(phase);
        },
      });

      if (res.success && res.batch) {
        setUploadProgress(100);
        setActiveBatch(res.batch);
        localStorage.setItem(STORAGE_ACTIVE_BATCH_KEY, res.batch.id);

        setMappingState({
          worksheetName: res.batch.worksheet_name || '',
          headerRow: res.batch.header_row || 1,
          emailColumn: res.batch.mapping_config?.emailColumn || '',
          nameColumn: res.batch.mapping_config?.nameColumn || '',
        });

        addToast({
          type: 'success',
          title: 'Spreadsheet Uploaded & Parsed',
          message: `Parsed ${res.batch.total_rows} records. Name: "${res.batch.mapping_config?.nameColumn || 'Select'}", Email: "${res.batch.mapping_config?.emailColumn || 'Select'}".`,
        });

        if (res.batch.ignored_columns && res.batch.ignored_columns.length > 0) {
          addToast({
            type: 'warning',
            title: 'Unsupported Columns Ignored',
            message: `Ignored extra columns (${res.batch.ignored_columns.join(', ')}). Only Full Name and Email Address are imported.`,
          });
        }

        // Advance to Step 2 (Configuration & Mapping)
        setCurrentStep(2);
      } else if (res.errorCode !== 'ABORTED') {
        setUploadError(res.error || 'File upload failed. Ensure the spreadsheet is valid.');
      }
    } catch (err: any) {
      if (err?.name !== 'AbortError') {
        setUploadError(err.message || 'An unexpected error occurred during upload.');
      }
    } finally {
      if (uploadAbortRef.current === controller) {
        uploadAbortRef.current = null;
      }
      setIsUploading(false);
    }
  };

  // Step 2: Update Mapping
  const handleApplyMapping = async () => {
    if (!activeBatch?.id) return;
    if (!mappingState.nameColumn) {
      addToast({
        type: 'error',
        title: 'Full Name Column Required',
        message: 'You must map a Full Name column before proceeding.',
      });
      return;
    }
    if (!mappingState.emailColumn) {
      addToast({
        type: 'error',
        title: 'Email Column Required',
        message: 'You must map an Email Address column before proceeding.',
      });
      return;
    }
    if (mappingState.emailColumn === mappingState.nameColumn) {
      addToast({
        type: 'error',
        title: 'Duplicate Column Selection',
        message: 'Full Name and Email Address must be mapped to different columns.',
      });
      return;
    }

    setIsUpdatingMapping(true);
    try {
      const res = await ImportService.updateMapping(activeBatch.id, {
        emailColumn: mappingState.emailColumn,
        nameColumn: mappingState.nameColumn,
        headerRow: mappingState.headerRow,
        worksheetName: mappingState.worksheetName,
      });

      if (res.success && res.batch) {
        setActiveBatch(res.batch);
        addToast({
          type: 'success',
          title: 'Mapping Applied',
          message: `Validated ${res.batch.total_rows} rows: ${res.batch.valid_count} valid, ${res.batch.duplicate_count} duplicates, ${res.batch.invalid_count} invalid.`,
        });
        setCurrentStep(3); // Advance to Step 3 (Summary)
      } else {
        addToast({
          type: 'error',
          title: 'Mapping Update Failed',
          message: res.error || 'Failed to re-validate mapping.',
        });
      }
    } catch (err: any) {
      addToast({
        type: 'error',
        title: 'Error',
        message: err.message,
      });
    } finally {
      setIsUpdatingMapping(false);
    }
  };

  // Step 4: Toggle Row Selection
  const handleToggleRowSelection = async (row: ImportBatchRowRecord) => {
    if (!activeBatch?.id) return;
    if (row.validation_status === 'invalid' || row.validation_status === 'duplicate') return;

    setIsUpdatingSelection(true);
    const newSelected = !row.is_selected;

    // Optimistic UI update
    setStagedRows((prev) =>
      prev.map((r) => (r.id === row.id ? { ...r, is_selected: newSelected } : r))
    );

    try {
      const res = await ImportService.updateSelection(activeBatch.id, {
        rowIds: [row.id],
        isSelected: newSelected,
      });

      if (res.success) {
        setActiveBatch((prev) => (prev ? { ...prev, selected_count: res.selectedCount } : prev));
      }
    } catch (err: any) {
      // Revert on failure
      fetchStagedRows(rowsPagination.page);
    } finally {
      setIsUpdatingSelection(false);
    }
  };

  // Toggle select all on current page
  const handleToggleSelectAllOnPage = async (selectAll: boolean) => {
    if (!activeBatch?.id) return;
    const eligibleRows = stagedRows.filter(
      (r) => r.validation_status === 'valid' || r.validation_status === 'warning'
    );
    if (eligibleRows.length === 0) return;

    setIsUpdatingSelection(true);
    const rowIds = eligibleRows.map((r) => r.id);

    setStagedRows((prev) =>
      prev.map((r) =>
        r.validation_status === 'valid' || r.validation_status === 'warning'
          ? { ...r, is_selected: selectAll }
          : r
      )
    );

    try {
      const res = await ImportService.updateSelection(activeBatch.id, {
        rowIds,
        isSelected: selectAll,
      });

      if (res.success) {
        setActiveBatch((prev) => (prev ? { ...prev, selected_count: res.selectedCount } : prev));
      }
    } finally {
      setIsUpdatingSelection(false);
    }
  };

  // Step 4: Recipient Management Handlers (Add / Append CSV-XLSX / Edit / Remove Selected / Clear List)
  const handleToggleMarkDelete = (rowId: string) => {
    setMarkedDeleteIds((prev) =>
      prev.includes(rowId) ? prev.filter((id) => id !== rowId) : [...prev, rowId]
    );
  };

  const handleToggleMarkAllVisible = () => {
    const visibleIds = stagedRows.map((r) => r.id);
    if (visibleIds.length === 0) return;
    const allMarked = visibleIds.every((id) => markedDeleteIds.includes(id));
    if (allMarked) {
      setMarkedDeleteIds((prev) => prev.filter((id) => !visibleIds.includes(id)));
    } else {
      setMarkedDeleteIds((prev) => Array.from(new Set([...prev, ...visibleIds])));
    }
  };

  const openAddRecipientModal = () => {
    setRecipientModal({
      isOpen: true,
      mode: 'add',
      name: '',
      email: '',
      error: undefined,
    });
  };

  const openEditRecipientModal = (row: ImportBatchRowRecord) => {
    setRecipientModal({
      isOpen: true,
      mode: 'edit',
      rowId: row.id,
      name: row.recipient_name || '',
      email: row.recipient_email || '',
      error: undefined,
    });
  };

  const handleSaveRecipientModal = async () => {
    if (!activeBatch?.id || isMutatingRows) return;
    const name = recipientModal.name.trim();
    const email = recipientModal.email.trim().toLowerCase();

    if (!name) {
      setRecipientModal((prev) => ({ ...prev, error: 'Full Name is required.' }));
      return;
    }
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      setRecipientModal((prev) => ({ ...prev, error: 'Enter a valid email address.' }));
      return;
    }

    setIsMutatingRows(true);
    try {
      if (recipientModal.mode === 'add') {
        const res = await ImportService.addManualRecipient(activeBatch.id, {
          recipient_name: name,
          recipient_email: email,
        });
        if (!res.success) {
          setRecipientModal((prev) => ({ ...prev, error: res.error || 'Could not add recipient.' }));
          return;
        }
        if (res.batch) setActiveBatch(res.batch);
        await fetchStagedRows(1, statusFilter, debouncedSearchQuery);
        setRowsPagination((p) => ({ ...p, page: 1 }));
        setRecipientModal((prev) => ({ ...prev, isOpen: false }));
        addToast({
          type: 'success',
          title: 'Recipient Added',
          message: `${name} <${email}> added to the campaign list.`,
        });
      } else if (recipientModal.rowId) {
        const res = await ImportService.editBatchRow(activeBatch.id, recipientModal.rowId, {
          recipient_name: name,
          recipient_email: email,
        });
        if (!res.success) {
          setRecipientModal((prev) => ({ ...prev, error: res.error || 'Could not update recipient.' }));
          return;
        }
        if (res.batch) setActiveBatch(res.batch);
        await fetchStagedRows(rowsPagination.page, statusFilter, debouncedSearchQuery);
        setRecipientModal((prev) => ({ ...prev, isOpen: false }));
        addToast({
          type: 'success',
          title: 'Recipient Updated',
          message: `Updated recipient details for ${name} <${email}>.`,
        });
      }
    } finally {
      setIsMutatingRows(false);
    }
  };

  const handleAppendRecipientsFile = async (file: File) => {
    if (!activeBatch?.id || isAppendingFile) return;
    setIsAppendingFile(true);
    try {
      const res = await ImportService.appendFileToBatch(activeBatch.id, file);
      if (!res.success) {
        addToast({
          type: 'error',
          title: 'Import Recipients Failed',
          message: res.error || 'Could not import additional recipients from spreadsheet.',
        });
        return;
      }
      if (res.batch) setActiveBatch(res.batch);
      setMarkedDeleteIds([]);
      await fetchStagedRows(1, statusFilter, debouncedSearchQuery);
      setRowsPagination((p) => ({ ...p, page: 1 }));
      addToast({
        type: 'success',
        title: 'Additional Recipients Imported',
        message: `Added ${res.addedCount ?? 0} row(s) from ${file.name}.`,
      });
    } finally {
      setIsAppendingFile(false);
      if (appendFileInputRef.current) {
        appendFileInputRef.current.value = '';
      }
    }
  };

  const handleConfirmDeleteAction = async () => {
    if (!activeBatch?.id || isMutatingRows) return;
    setIsMutatingRows(true);
    try {
      const payload =
        deleteConfirm.mode === 'clear'
          ? { clearAll: true }
          : deleteConfirm.mode === 'selected'
          ? { rowIds: markedDeleteIds }
          : deleteConfirm.row
          ? { rowIds: [deleteConfirm.row.id] }
          : null;
      if (!payload) return;

      const res = await ImportService.removeBatchRows(activeBatch.id, payload);
      if (!res.success) {
        addToast({
          type: 'error',
          title: 'Delete Failed',
          message: res.error || 'Could not remove recipients from the staged list.',
        });
        return;
      }

      if (res.batch) setActiveBatch(res.batch);
      if (deleteConfirm.mode === 'clear') {
        setMarkedDeleteIds([]);
      } else if (deleteConfirm.mode === 'selected') {
        setMarkedDeleteIds([]);
      } else if (deleteConfirm.row) {
        setMarkedDeleteIds((prev) => prev.filter((id) => id !== deleteConfirm.row?.id));
      }

      setDeleteConfirm({ isOpen: false, mode: 'single' });
      await fetchStagedRows(1, statusFilter, debouncedSearchQuery);
      setRowsPagination((p) => ({ ...p, page: 1 }));
      addToast({
        type: 'success',
        title: res.deletedAll ? 'Recipient List Cleared' : 'Recipients Removed',
        message: res.deletedAll
          ? 'All staged recipients were cleared. You can add or import new recipients below.'
          : `Removed ${res.deletedCount ?? 0} recipient record(s).`,
      });
    } finally {
      setIsMutatingRows(false);
    }
  };

  // Step 6: Commit Campaign Creation (either as Ready or Save & Start Bulk Mail)
  const handleConfirmCommit = async (startImmediately = false) => {
    if (!activeBatch?.id) return;
    if (!campaignTitle.trim()) {
      addToast({ type: 'warning', title: 'Missing Title', message: 'Enter a campaign title before saving.' });
      return;
    }
    const finalSubject = (campaignSubject || selectedTemplate?.subject || '').trim();
    const finalHtml = campaignHtml || selectedTemplate?.html_content || '';
    const finalText = campaignText || selectedTemplate?.text_content || '';

    if (!finalSubject) {
      addToast({ type: 'warning', title: 'Missing Subject', message: 'Enter an email subject line before committing.' });
      return;
    }
    if (!finalHtml.trim() && !finalText.trim()) {
      addToast({ type: 'warning', title: 'Missing Content', message: 'Provide email HTML or text content before committing.' });
      return;
    }

    setCommitActionMode(startImmediately ? 'start' : 'ready');
    setIsCommitting(true);
    const idempotencyKey = `snpsunexus_commit_${activeBatch.id}_${Date.now()}`;

    try {
      const res = await ImportService.commitImport(activeBatch.id, {
        campaignName: campaignTitle.trim(),
        templateId: selectedTemplateId && selectedTemplateId !== 'custom' ? selectedTemplateId : null,
        idempotencyKey,
        subject: finalSubject,
        html_content: finalHtml,
        text_content: finalText,
        blocks: campaignBlocks.length > 0 ? campaignBlocks : undefined,
        startImmediately,
      });

      if (res.success && res.campaign_id) {
        if (user?.id) {
          void IndexedDbDraftStore.removeDraft(user.id, `bulk_campaign_content_${activeBatch.id}`);
        }
        setCommittedResult({
          ...res,
          startedImmediately: startImmediately,
        });
        setActiveBatch((prev) =>
          prev
            ? {
                ...prev,
                status: 'Committed',
                committed_campaign_id: res.campaign_id,
              }
            : prev
        );
        localStorage.removeItem(STORAGE_ACTIVE_BATCH_KEY);
        setIsConfirmationModalOpen(false);
        await refreshQueueBadge();

        addToast({
          type: 'success',
          title: startImmediately ? 'Bulk Campaign Started' : 'Bulk Campaign Prepared',
          message: startImmediately
            ? `Campaign "${campaignTitle}" started with ${res.recipients_count} recipients — dispatching at >=5s interval.`
            : `Campaign "${campaignTitle}" saved with ${res.recipients_count} pending recipients. You can review/add/delete recipients before starting.`,
        });

        if (startImmediately) {
          void triggerImmediateQueueStep();
          navigate(`/sending-queue?campaign=${encodeURIComponent(res.campaign_id)}`);
        }
      } else {
        addToast({
          type: 'error',
          title: 'Commit Failed',
          message: res.error || 'Failed to commit campaign.',
        });
      }
    } catch (err: any) {
      addToast({
        type: 'error',
        title: 'Commit Error',
        message: err.message,
      });
    } finally {
      setIsCommitting(false);
    }
  };

  // Cancel / Reset Import
  const handleResetImport = async () => {
    if (isResetting) return;
    setIsResetting(true);
    try {
      if (activeBatch?.id && activeBatch.status !== 'Committed' && !committedResult) {
        await ImportService.cancelImport(activeBatch.id);
      }
      if (user?.id && activeBatch?.id) {
        void IndexedDbDraftStore.removeDraft(user.id, `bulk_campaign_content_${activeBatch.id}`);
      }
      localStorage.removeItem(STORAGE_ACTIVE_BATCH_KEY);
      setActiveBatch(null);
      setSelectedFile(null);
      setStagedRows([]);
      setCommittedResult(null);
      setHasCustomEdits(false);
      setDraftRestored(false);
      setCampaignSubject('');
      setCampaignHtml('');
      setCampaignText('');
      setCampaignBlocks([]);
      setCurrentStep(1);
      addToast({
        type: 'info',
        title: 'Import Reset',
        message: 'Import workflow reset. Ready for new spreadsheet upload.',
      });
    } finally {
      setIsResetting(false);
    }
  };

  // Download official clean two-column template (CSV, XLSX, or XLS)
  const handleDownloadTemplate = (format: 'csv' | 'xlsx' | 'xls') => {
    const filename = ExportService.downloadRecipientTemplate(format);
    addToast({
      type: 'success',
      title: `Template ${format.toUpperCase()} Downloaded`,
      message: `Downloaded clean two-column template (${filename}) with Full Name and Email Address.`,
    });
  };

  // Steps breadcrumb titles
  const stepsList = [
    { number: 1, title: 'Import Recipients' },
    { number: 2, title: 'Configure Columns' },
    { number: 3, title: 'Validation Summary' },
    { number: 4, title: 'Manage Recipients' },
    { number: 5, title: 'Edit, Preview & Send' },
  ];

  return (
    <div className="space-y-6">
      {/* Hidden File Input (Initial Upload) */}
      <input
        ref={fileInputRef}
        type="file"
        accept=".csv, .xlsx, .xls, text/csv, application/vnd.openxmlformats-officedocument.spreadsheetml.sheet, application/vnd.ms-excel"
        onChange={(e) => {
          if (e.target.files && e.target.files.length > 0) {
            handleFileChosen(e.target.files[0]);
          }
        }}
        className="hidden"
      />
      {/* Hidden File Input (Append Recipients to Existing List) */}
      <input
        ref={appendFileInputRef}
        type="file"
        accept=".csv, .xlsx, .xls, text/csv, application/vnd.openxmlformats-officedocument.spreadsheetml.sheet, application/vnd.ms-excel"
        onChange={(e) => {
          if (e.target.files && e.target.files.length > 0) {
            void handleAppendRecipientsFile(e.target.files[0]);
          }
        }}
        className="hidden"
      />

      {/* Top Header & Workflow Stepper Navigation */}
      <Card className="border-b-4 border-b-[#1456AD]">
        <div className="flex flex-col md:flex-row items-start md:items-center justify-between gap-4">
          <div>
            <h2 className="text-lg font-bold text-[#172E58] flex items-center gap-2">
              <Database size={20} className="text-[#1456AD]" />
              Bulk Recipient Import & Campaign Preparation
            </h2>
            <p className="text-xs text-[#64748B] mt-0.5">
              Secure recipient ingestion with RFC 5322 syntax validation, deduplication, and template snapshotting
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <Button
              variant="outline"
              size="sm"
              icon={<Download size={13} />}
              onClick={() => handleDownloadTemplate('csv')}
              className="text-xs"
            >
              Template CSV
            </Button>
            <Button
              variant="outline"
              size="sm"
              icon={<Download size={13} />}
              onClick={() => handleDownloadTemplate('xlsx')}
              className="text-xs"
            >
              Template XLSX
            </Button>
            <Button
              variant="outline"
              size="sm"
              icon={<Download size={13} />}
              onClick={() => handleDownloadTemplate('xls')}
              className="text-xs"
            >
              Template XLS
            </Button>

            {activeBatch && !committedResult && (
              <Button
                variant="ghost"
                size="sm"
                isLoading={isResetting}
                loadingText="Cancelling..."
                icon={<RefreshCw size={13} />}
                onClick={handleResetImport}
                className="text-xs text-rose-600 hover:text-rose-700 hover:bg-rose-50"
              >
                Reset Import
              </Button>
            )}
          </div>
        </div>

        {/* 5-Step Visual Progress Bar */}
        {!committedResult && (
          <div className="mt-6 pt-4 border-t border-[#CBD5E1]">
            <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
              {stepsList.map((step) => {
                const isCompleted = currentStep > step.number;
                const isCurrent = currentStep === step.number;
                const isClickable = activeBatch !== null && step.number <= (activeBatch ? 5 : 1);

                return (
                  <button
                    key={step.number}
                    disabled={!isClickable}
                    onClick={() => isClickable && setCurrentStep(step.number)}
                    className={`flex items-center gap-2.5 p-2 rounded-lg border text-left transition-all ${
                      isCurrent
                        ? 'border-[#1456AD] bg-[#EBF3FC] text-[#1456AD] shadow-xs'
                        : isCompleted
                        ? 'border-emerald-200 bg-emerald-50/60 text-emerald-800'
                        : 'border-[#CBD5E1] bg-[#F8FAFC] text-[#64748B] opacity-70'
                    } ${isClickable ? 'cursor-pointer hover:border-[#1456AD]/50' : 'cursor-not-allowed'}`}
                  >
                    <div
                      className={`w-6 h-6 rounded-full flex items-center justify-center font-bold text-xs shrink-0 ${
                        isCurrent
                          ? 'bg-[#1456AD] text-white'
                          : isCompleted
                          ? 'bg-emerald-600 text-white'
                          : 'bg-slate-200 text-slate-600'
                      }`}
                    >
                      {isCompleted ? <CheckCircle2 size={14} /> : step.number}
                    </div>
                    <span className="text-xs font-semibold truncate">{step.title}</span>
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </Card>

      {/* Committed Success View */}
      {committedResult && (
        <Card className="bg-white border-2 border-emerald-500 shadow-md p-6 text-center space-y-4">
          <div className="w-16 h-16 rounded-full bg-emerald-100 text-emerald-600 flex items-center justify-center mx-auto">
            <CheckCircle2 size={36} />
          </div>

          <div className="max-w-md mx-auto space-y-1">
            <h3 className="text-lg font-bold text-[#172E58]">Bulk Campaign Successfully Prepared</h3>
            <p className="text-xs text-[#64748B]">
              The recipient list has been validated and saved to campaigns.
            </p>
          </div>

          <div className="bg-[#F8FAFC] border border-[#CBD5E1] p-4 rounded-xl max-w-lg mx-auto grid grid-cols-2 gap-4 text-xs text-left">
            <div>
              <span className="text-[#64748B] block text-[11px]">Campaign Title:</span>
              <strong className="text-[#172E58]">{campaignTitle}</strong>
            </div>
            <div>
              <span className="text-[#64748B] block text-[11px]">Campaign ID:</span>
              <strong className="text-[#1456AD] font-mono text-[11px] truncate block" title={committedResult.campaign_id}>
                {committedResult.campaign_id}
              </strong>
            </div>
            <div>
              <span className="text-[#64748B] block text-[11px]">Enqueued Recipients:</span>
              <strong className="text-emerald-700">{committedResult.recipients_count} Pending Recipients</strong>
            </div>
            <div>
              <span className="text-[#64748B] block text-[11px]">Campaign Status:</span>
              <span className={`px-2 py-0.5 rounded font-bold text-[10px] ${
                committedResult.startedImmediately ? 'bg-blue-100 text-blue-800' : 'bg-emerald-100 text-emerald-800'
              }`}>
                {committedResult.startedImmediately ? 'Running (Queued)' : 'Ready (Prepared)'}
              </span>
            </div>
          </div>

          <div className="p-3 bg-[#EBF3FC] border border-[#1456AD]/25 rounded-lg max-w-lg mx-auto text-[#172E58] text-xs flex items-start gap-2 text-left">
            <ShieldCheck size={16} className="shrink-0 mt-0.5 text-[#1456AD]" />
            <div>
              <strong>Recipient Roster & Campaign Snapshot Persisted</strong>
              <p className="mt-0.5 text-[11px] text-slate-700">
                All {committedResult.recipients_count} imported recipients and your customized campaign subject &amp; HTML body are stored in PostgreSQL. Open the campaign in Sending Queue to add/remove recipients, inspect stored content, or launch sequential sending.
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-center gap-3 pt-2">
            <Button
              variant="outline"
              size="md"
              onClick={handleResetImport}
            >
              Start Another Import
            </Button>
            <Button
              variant="gold"
              size="md"
              icon={<Users size={16} />}
              onClick={() => navigate(`/sending-queue?campaign=${encodeURIComponent(committedResult.campaign_id)}`)}
              className="font-bold"
            >
              Manage Recipients &amp; Queue
            </Button>
            <Button
              variant="primary"
              size="md"
              icon={<ArrowRight size={16} />}
              onClick={() => navigateTo('email-activity')}
            >
              View in Email Activity
            </Button>
          </div>
        </Card>
      )}

      {/* Auth gate if administrator is not signed in */}
      {!isAuthLoading && !user && (
        <StateNotice
          kind="auth_required"
          message="Sign in as an administrator to upload recipient spreadsheets and persist bulk campaigns."
        />
      )}

      {/* STEP 1: UPLOAD SPREADSHEET */}
      {!committedResult && currentStep === 1 && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-stretch">
          <div className="lg:col-span-7 min-w-0 flex flex-col">
            <Card className="h-full flex flex-col justify-between">
              <CardHeader
                title="Select Recipient Spreadsheet"
                subtitle="Upload CSV, XLSX, or legacy XLS roster with up to 10,000 recipient rows"
              />

              <div
                role="button"
                tabIndex={0}
                aria-label="Drop spreadsheet here or press Enter to browse files"
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    fileInputRef.current?.click();
                  }
                }}
                onDragOver={(e) => { e.preventDefault(); setIsDragOver(true); }}
                onDragLeave={() => setIsDragOver(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setIsDragOver(false);
                  if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
                    handleFileChosen(e.dataTransfer.files[0]);
                  }
                }}
                onClick={() => fileInputRef.current?.click()}
                className={`border-2 border-dashed rounded-[12px] p-8 text-center transition-all duration-150 ease-out snpsu-focus-ring cursor-pointer ${
                  isDragOver
                    ? 'border-[#1456AD] bg-[#EBF3FC]/75 scale-[1.005] shadow-md'
                    : 'border-[#CBD5E1] bg-[#F8FAFC] hover:border-[#1456AD]/70 hover:bg-[#F4F8FF]/60'
                }`}
              >
                <div className="w-14 h-14 mx-auto rounded-full bg-[#EBF3FC] text-[#1456AD] flex items-center justify-center mb-3.5 shadow-xs">
                  <UploadCloud size={28} />
                </div>

                <h4 className="text-sm font-semibold text-[#172E58]">
                  {selectedFile ? selectedFile.name : 'Drop spreadsheet here or click to browse'}
                </h4>
                <p className="text-xs text-[#64748B] max-w-md mx-auto mt-1 mb-4">
                  Supported formats: <strong className="text-[#1E293B]">.csv, .xlsx, .xls</strong> (Max file size: 10 MB)
                </p>

                {selectedFile ? (
                  <div className="inline-flex items-center gap-2 p-2 bg-white rounded-lg border border-[#CBD5E1] shadow-xs text-xs text-[#172E58]">
                    <FileSpreadsheet size={16} className="text-[#1456AD]" />
                    <span className="font-semibold">{selectedFile.name}</span>
                    <span className="text-[#64748B]">({(selectedFile.size / 1024).toFixed(1)} KB)</span>
                  </div>
                ) : (
                  <Button variant="primary" size="md" onClick={(e) => { e.stopPropagation(); fileInputRef.current?.click(); }}>
                    Browse Local Files
                  </Button>
                )}
              </div>

              {uploadError && (
                <div className="mt-3 p-3 bg-rose-50 border border-rose-200 rounded-lg text-rose-800 text-xs flex items-center gap-2">
                  <AlertCircle size={16} className="shrink-0 text-rose-600" />
                  <span>{uploadError}</span>
                </div>
              )}

              {isUploading && (
                <div className="mt-3">
                  <ProgressIndicator
                    progress={uploadProgress}
                    label={
                      uploadPhase === 'processing'
                        ? 'Parsing & validating recipient rows on server...'
                        : 'Uploading recipient spreadsheet...'
                    }
                    subLabel={
                      selectedFile
                        ? `${selectedFile.name} (${(selectedFile.size / 1024).toFixed(1)} KB)`
                        : undefined
                    }
                  />
                </div>
              )}

              {selectedFile && (
                <div className="mt-4 pt-3 border-t border-[#CBD5E1] flex items-center justify-between gap-3">
                  <span className="text-xs text-[#64748B]">
                    {isUploading
                      ? 'Transfer & validation active'
                      : 'Ready for server-side parsing & verification'}
                  </span>
                  <Button
                    variant="gold"
                    size="md"
                    isLoading={isUploading}
                    loadingText={uploadPhase === 'processing' ? 'Validating Roster...' : 'Uploading...'}
                    onClick={handleStartUpload}
                    icon={<ArrowRight size={16} />}
                    className="font-bold"
                  >
                    Upload & Process Roster
                  </Button>
                </div>
              )}
            </Card>
          </div>

          {/* Guidelines Sidebar */}
          <div className="lg:col-span-5 min-w-0 flex flex-col">
            <Card className="h-full flex flex-col justify-between">
              <CardHeader
                title="System Requirements & Ingestion Rules"
                subtitle="Authoritative backend verification specifications"
                action={<Info size={16} className="text-[#64748B]" />}
              />

              <div className="space-y-3 text-xs text-[#1E293B]">
                <div className="p-3 bg-[#EBF3FC] rounded-lg border border-[#1456AD]/25 space-y-1.5">
                  <strong className="text-[#172E58] block">1. Simplified Two-Column Schema</strong>
                  <p className="text-[11px] text-[#1E293B] leading-relaxed">
                    Recipient spreadsheets require <strong>ONLY TWO</strong> mandatory columns: <code>Full Name</code> and <code>Email Address</code>. Extra columns in older spreadsheets (such as Department or Role) are safely ignored.
                  </p>
                  <div className="flex flex-wrap gap-2 pt-1.5">
                    <button
                      type="button"
                      onClick={() => handleDownloadTemplate('csv')}
                      className="text-[11px] font-semibold text-[#1456AD] hover:bg-[#1456AD]/10 hover:border-[#1456AD]/50 bg-white border border-[#1456AD]/25 px-2.5 py-1 rounded-md snpsu-control-pill"
                    >
                      Download CSV Template
                    </button>
                    <button
                      type="button"
                      onClick={() => handleDownloadTemplate('xlsx')}
                      className="text-[11px] font-semibold text-[#1456AD] hover:bg-[#1456AD]/10 hover:border-[#1456AD]/50 bg-white border border-[#1456AD]/25 px-2.5 py-1 rounded-md snpsu-control-pill"
                    >
                      Download XLSX Template
                    </button>
                    <button
                      type="button"
                      onClick={() => handleDownloadTemplate('xls')}
                      className="text-[11px] font-semibold text-[#1456AD] hover:bg-[#1456AD]/10 hover:border-[#1456AD]/50 bg-white border border-[#1456AD]/25 px-2.5 py-1 rounded-md snpsu-control-pill"
                    >
                      Download XLS Template
                    </button>
                  </div>
                </div>

                <div className="p-3 bg-[#F8FAFC] rounded-lg border border-[#CBD5E1] space-y-1">
                  <strong className="text-[#172E58] block">2. File Format & Magic Bytes</strong>
                  <p className="text-[11px] text-[#64748B] leading-relaxed">
                    Supports <code>.csv</code>, <code>.xlsx</code>, and legacy <code>.xls</code> up to 10 MB / 10,000 rows. Binary signatures are verified in memory with zero permanent file storage.
                  </p>
                </div>

                <div className="p-3 bg-[#F8FAFC] rounded-lg border border-[#CBD5E1] space-y-1">
                  <strong className="text-[#172E58] block">3. Mandatory Field & Duplicate Checks</strong>
                  <p className="text-[11px] text-[#64748B] leading-relaxed">
                    Both Full Name and a syntactically valid Email Address are required for every row. Case-insensitive duplicate emails are flagged automatically so each recipient is contacted once.
                  </p>
                </div>
              </div>
            </Card>
          </div>
        </div>
      )}

      {/* STEP 2: CONFIGURE MAPPING */}
      {!committedResult && currentStep === 2 && activeBatch && (
        <Card>
          <CardHeader
            title="Map Mandatory Recipient Fields"
            subtitle={`File: ${activeBatch.original_filename} • ${activeBatch.total_rows} rows detected • Accepts Full Name and Email Address only`}
          />

          <div className="space-y-6 text-xs text-[#1E293B] mt-2">
            {liveIgnoredColumns.length > 0 && (
              <div className="p-3.5 bg-amber-50 border border-amber-200 rounded-xl flex items-start gap-2.5 text-amber-900">
                <AlertTriangle size={16} className="shrink-0 mt-0.5 text-amber-600" />
                <div>
                  <strong className="block text-xs">
                    Extra Unsupported Columns Will Be Ignored ({liveIgnoredColumns.join(', ')})
                  </strong>
                  <p className="text-[11px] text-amber-800 mt-0.5 leading-relaxed">
                    SNPSUNEXUS Mail Studio now accepts only <strong>Full Name</strong> and <strong>Email Address</strong> from recipient spreadsheets. Any extra columns (such as Department or Role) are automatically ignored and will not be stored.
                  </p>
                </div>
              </div>
            )}

            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4 p-4 bg-[#F8FAFC] rounded-xl border border-[#CBD5E1]">
              {/* Worksheet Selector (for Excel) */}
              {activeBatch.file_type !== 'csv' && (
                <div>
                  <label className="block text-xs font-semibold text-[#172E58] mb-1.5">
                    Select Worksheet
                  </label>
                  <select
                    value={mappingState.worksheetName}
                    onChange={(e) => setMappingState({ ...mappingState, worksheetName: e.target.value })}
                    className="w-full bg-white border border-[#CBD5E1] rounded-[10px] text-xs px-3 h-10 focus:outline-none focus:border-[#1456AD] focus:ring-2 focus:ring-[#1456AD]/15"
                  >
                    {(activeBatch.available_sheets || ['Sheet1']).map((s) => (
                      <option key={s} value={s}>{s}</option>
                    ))}
                  </select>
                </div>
              )}

              {/* Header Row Index */}
              <div>
                <label className="block text-xs font-semibold text-[#172E58] mb-1.5">
                  Header Row Number
                </label>
                <input
                  type="number"
                  min={1}
                  max={20}
                  value={mappingState.headerRow}
                  onChange={(e) => setMappingState({ ...mappingState, headerRow: parseInt(e.target.value, 10) || 1 })}
                  className="w-full bg-white border border-[#CBD5E1] rounded-[10px] text-xs px-3 h-10 focus:outline-none focus:border-[#1456AD] focus:ring-2 focus:ring-[#1456AD]/15"
                />
              </div>

              {/* Full Name Column Mapping */}
              <div>
                <label className="block text-xs font-semibold text-[#172E58] mb-1.5 flex items-center justify-between gap-2">
                  <span>Full Name Column (Required)</span>
                  <span className={`text-[10px] font-bold whitespace-nowrap ${mappingState.nameColumn ? 'text-emerald-600' : 'text-amber-600'}`}>
                    {mappingState.nameColumn ? 'Mapped' : 'Select'}
                  </span>
                </label>
                <select
                  value={mappingState.nameColumn}
                  onChange={(e) => setMappingState({ ...mappingState, nameColumn: e.target.value })}
                  className="w-full bg-white border border-[#1456AD] rounded-[10px] text-xs px-3 h-10 font-semibold text-[#172E58] focus:outline-none focus:ring-2 focus:ring-[#1456AD]/15"
                >
                  <option value="">-- Choose Full Name Column --</option>
                  {(activeBatch.headers || []).map((h) => (
                    <option key={h} value={h}>{h}</option>
                  ))}
                </select>
              </div>

              {/* Email Column Mapping */}
              <div>
                <label className="block text-xs font-semibold text-[#172E58] mb-1.5 flex items-center justify-between gap-2">
                  <span>Email Column (Required)</span>
                  <span className={`text-[10px] font-bold whitespace-nowrap ${mappingState.emailColumn ? 'text-emerald-600' : 'text-amber-600'}`}>
                    {mappingState.emailColumn ? 'Mapped' : 'Select'}
                  </span>
                </label>
                <select
                  value={mappingState.emailColumn}
                  onChange={(e) => setMappingState({ ...mappingState, emailColumn: e.target.value })}
                  className="w-full bg-white border border-[#1456AD] rounded-[10px] text-xs px-3 h-10 font-semibold text-[#1456AD] focus:outline-none focus:ring-2 focus:ring-[#1456AD]/15"
                >
                  <option value="">-- Choose Email Column --</option>
                  {(activeBatch.headers || []).map((h) => (
                    <option key={h} value={h}>{h}</option>
                  ))}
                </select>
              </div>
            </div>

            {/* Navigation Actions */}
            <div className="flex items-center justify-between pt-3 border-t border-[#CBD5E1]">
              <Button
                variant="outline"
                size="md"
                icon={<ArrowLeft size={16} />}
                onClick={() => setCurrentStep(1)}
              >
                Back to Upload
              </Button>

              <Button
                variant="primary"
                size="md"
                isLoading={isUpdatingMapping}
                loadingText="Validating Mapping..."
                icon={<ArrowRight size={16} />}
                onClick={handleApplyMapping}
                className="font-bold"
              >
                Apply Mapping & Validate
              </Button>
            </div>
          </div>
        </Card>
      )}

      {/* STEP 3: VALIDATION SUMMARY */}
      {!committedResult && currentStep === 3 && activeBatch && (
        <div className="space-y-6">
          {/* Summary Metric Cards */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <div className="bg-white p-4 rounded-xl border border-[#CBD5E1] shadow-xs flex items-center justify-between">
              <div>
                <p className="text-[11px] font-semibold text-[#64748B] uppercase">Total Rows</p>
                <p className="text-2xl font-bold text-[#172E58] mt-0.5">{activeBatch.total_rows}</p>
              </div>
              <div className="p-2.5 rounded-lg bg-slate-100 text-slate-600">
                <FileSpreadsheet size={22} />
              </div>
            </div>

            <div className="bg-white p-4 rounded-xl border border-emerald-200 shadow-xs flex items-center justify-between">
              <div>
                <p className="text-[11px] font-semibold text-emerald-700 uppercase">Valid & Ready</p>
                <p className="text-2xl font-bold text-emerald-700 mt-0.5">{activeBatch.valid_count}</p>
              </div>
              <div className="p-2.5 rounded-lg bg-emerald-50 text-emerald-600">
                <CheckCircle2 size={22} />
              </div>
            </div>

            <div className="bg-white p-4 rounded-xl border border-amber-200 shadow-xs flex items-center justify-between">
              <div>
                <p className="text-[11px] font-semibold text-amber-700 uppercase">Duplicates</p>
                <p className="text-2xl font-bold text-amber-700 mt-0.5">{activeBatch.duplicate_count}</p>
              </div>
              <div className="p-2.5 rounded-lg bg-amber-50 text-amber-600">
                <Copy size={22} />
              </div>
            </div>

            <div className="bg-white p-4 rounded-xl border border-rose-200 shadow-xs flex items-center justify-between">
              <div>
                <p className="text-[11px] font-semibold text-rose-700 uppercase">Invalid / Missing Fields</p>
                <p className="text-2xl font-bold text-rose-700 mt-0.5">{activeBatch.invalid_count}</p>
              </div>
              <div className="p-2.5 rounded-lg bg-rose-50 text-rose-600">
                <AlertCircle size={22} />
              </div>
            </div>
          </div>

          {/* Validation Analysis Box */}
          <Card>
            <CardHeader
              title="Authoritative Validation Ledger Summary"
              subtitle="Verification of mandatory Full Name and Email Address records vs suppressed duplicates and errors"
            />

            <div className="space-y-4 text-xs text-[#1E293B]">
              {activeBatch.ignored_columns && activeBatch.ignored_columns.length > 0 && (
                <div className="p-3 bg-amber-50 border border-amber-200 rounded-lg text-amber-900 flex items-start gap-2">
                  <AlertTriangle size={15} className="shrink-0 mt-0.5 text-amber-600" />
                  <span>
                    Unsupported columns ignored: <strong>{activeBatch.ignored_columns.join(', ')}</strong>. Only Full Name and Email Address are staged for import.
                  </span>
                </div>
              )}

              <div className="p-4 bg-[#F8FAFC] rounded-lg border border-[#CBD5E1] space-y-2">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-[#172E58]">Eligible for Campaign Staging:</span>
                  <span className="font-bold text-emerald-700 text-sm">
                    {activeBatch.valid_count + activeBatch.warning_count} Verified Recipients
                  </span>
                </div>
                <p className="text-[11px] text-[#64748B] leading-relaxed">
                  Only records with both a non-empty <strong>Full Name</strong> and a syntactically valid, unique <strong>Email Address</strong> are eligible for campaign staging. All {activeBatch.duplicate_count} duplicate addresses and {activeBatch.invalid_count} invalid or incomplete records are automatically excluded.
                </p>
              </div>

              <div className="flex items-center justify-between pt-2">
                <Button
                  variant="outline"
                  size="md"
                  icon={<ArrowLeft size={16} />}
                  onClick={() => setCurrentStep(2)}
                >
                  Adjust Column Mapping
                </Button>

                <Button
                  variant="primary"
                  size="md"
                  icon={<ArrowRight size={16} />}
                  onClick={() => setCurrentStep(4)}
                  className="font-bold"
                >
                  Proceed to Recipient Review
                </Button>
              </div>
            </div>
          </Card>
        </div>
      )}

      {/* STEP 4: RECIPIENT REVIEW TABLE */}
      {!committedResult && currentStep === 4 && activeBatch && (
        <Card>
            <CardHeader
              title="Recipient Management & Review Ledger"
              subtitle={`Total: ${activeBatch.total_rows} • Valid: ${activeBatch.valid_count} • Duplicates: ${activeBatch.duplicate_count} • Invalid: ${activeBatch.invalid_count} • Selected for send: ${activeBatch.selected_count}`}
              action={
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    variant="primary"
                    size="sm"
                    icon={<UserPlus size={14} />}
                    onClick={openAddRecipientModal}
                    disabled={isMutatingRows || isAppendingFile}
                  >
                    Add Recipient
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    icon={<Upload size={14} />}
                    isLoading={isAppendingFile}
                    loadingText="Importing..."
                    onClick={() => appendFileInputRef.current?.click()}
                    disabled={isMutatingRows}
                  >
                    Import Recipients
                  </Button>
                  {markedDeleteIds.length > 0 && (
                    <Button
                      variant="danger"
                      size="sm"
                      icon={<Trash2 size={14} />}
                      onClick={() => setDeleteConfirm({ isOpen: true, mode: 'selected' })}
                      disabled={isMutatingRows}
                    >
                      Remove Selected ({markedDeleteIds.length})
                    </Button>
                  )}
                  {activeBatch.total_rows > 0 && (
                    <Button
                      variant="ghost"
                      size="sm"
                      icon={<Trash2 size={14} />}
                      onClick={() => setDeleteConfirm({ isOpen: true, mode: 'clear' })}
                      disabled={isMutatingRows}
                      className="text-rose-600 hover:bg-rose-50 hover:text-rose-700"
                    >
                      Clear Recipient List
                    </Button>
                  )}
                </div>
              }
            />

          {/* Filters & Search Row */}
          <div className="px-4 py-2.5 bg-white border-t border-[#CBD5E1] flex flex-wrap items-center justify-between gap-3">
            {/* Status Filter Tabs */}
            <div className="flex flex-wrap items-center gap-1 bg-[#F4F6FA] p-1 rounded-lg border border-[#CBD5E1]">
              <button
                onClick={() => { setStatusFilter('all'); setRowsPagination((p) => ({ ...p, page: 1 })); }}
                className={`px-2.5 py-1 rounded text-xs font-semibold transition-all cursor-pointer ${
                  statusFilter === 'all' ? 'bg-white text-[#1456AD] shadow-xs' : 'text-[#64748B]'
                }`}
              >
                All ({activeBatch.total_rows})
              </button>
              <button
                onClick={() => { setStatusFilter('valid'); setRowsPagination((p) => ({ ...p, page: 1 })); }}
                className={`px-2.5 py-1 rounded text-xs font-semibold transition-all cursor-pointer ${
                  statusFilter === 'valid' ? 'bg-white text-emerald-700 shadow-xs' : 'text-[#64748B]'
                }`}
              >
                Valid ({activeBatch.valid_count})
              </button>
              {activeBatch.warning_count > 0 && (
                <button
                  onClick={() => { setStatusFilter('warning'); setRowsPagination((p) => ({ ...p, page: 1 })); }}
                  className={`px-2.5 py-1 rounded text-xs font-semibold transition-all cursor-pointer ${
                    statusFilter === 'warning' ? 'bg-white text-blue-700 shadow-xs' : 'text-[#64748B]'
                  }`}
                >
                  Warnings ({activeBatch.warning_count})
                </button>
              )}
              <button
                onClick={() => { setStatusFilter('duplicate'); setRowsPagination((p) => ({ ...p, page: 1 })); }}
                className={`px-2.5 py-1 rounded text-xs font-semibold transition-all cursor-pointer ${
                  statusFilter === 'duplicate' ? 'bg-white text-amber-700 shadow-xs' : 'text-[#64748B]'
                }`}
              >
                Duplicates ({activeBatch.duplicate_count})
              </button>
              <button
                onClick={() => { setStatusFilter('invalid'); setRowsPagination((p) => ({ ...p, page: 1 })); }}
                className={`px-2.5 py-1 rounded text-xs font-semibold transition-all cursor-pointer ${
                  statusFilter === 'invalid' ? 'bg-white text-rose-700 shadow-xs' : 'text-[#64748B]'
                }`}
              >
                Invalid ({activeBatch.invalid_count})
              </button>
            </div>

            {/* Search Recipients */}
            <div className="w-full sm:w-64">
              <Input
                placeholder="Search recipients by name or email..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                leftIcon={<Search size={14} />}
              />
            </div>
          </div>

          {/* Table Actions Toolbar */}
          <div className="p-3 bg-[#F8FAFC] border-y border-[#CBD5E1] flex flex-wrap items-center justify-between gap-3 text-xs">
            <div className="flex flex-wrap items-center gap-3">
              <button
                onClick={() => handleToggleSelectAllOnPage(true)}
                disabled={isUpdatingSelection || stagedRows.length === 0}
                className="text-[#1456AD] font-semibold hover:underline flex items-center gap-1 cursor-pointer disabled:opacity-40"
              >
                <CheckSquare size={13} />
                Include All on Page
              </button>
              <button
                onClick={() => handleToggleSelectAllOnPage(false)}
                disabled={isUpdatingSelection || stagedRows.length === 0}
                className="text-[#64748B] font-semibold hover:underline flex items-center gap-1 cursor-pointer disabled:opacity-40"
              >
                <Square size={13} />
                Exclude All on Page
              </button>
              {stagedRows.length > 0 && (
                <button
                  onClick={handleToggleMarkAllVisible}
                  disabled={isMutatingRows}
                  className="text-rose-600 font-semibold hover:underline flex items-center gap-1 cursor-pointer"
                >
                  <Trash2 size={13} />
                  {stagedRows.every((r) => markedDeleteIds.includes(r.id))
                    ? 'Unmark Page'
                    : 'Mark Page for Removal'}
                </button>
              )}
            </div>

            <div className="flex items-center gap-2">
              {isUpdatingSelection && <SyncStatusPill label="Saving selection..." />}
              {isLoadingRows && <SyncStatusPill label="Loading rows..." />}
              <span className="text-[#64748B]">Page {rowsPagination.page} of {rowsPagination.pages}</span>
              <div className="flex items-center gap-1">
                <button
                  disabled={rowsPagination.page <= 1 || isLoadingRows}
                  onClick={() => setRowsPagination((p) => ({ ...p, page: p.page - 1 }))}
                  className="p-1 rounded border border-[#CBD5E1] bg-white disabled:opacity-40 cursor-pointer"
                >
                  <ChevronLeft size={14} />
                </button>
                <button
                  disabled={rowsPagination.page >= rowsPagination.pages || isLoadingRows}
                  onClick={() => setRowsPagination((p) => ({ ...p, page: p.page + 1 }))}
                  className="p-1 rounded border border-[#CBD5E1] bg-white disabled:opacity-40 cursor-pointer"
                >
                  <ChevronRight size={14} />
                </button>
              </div>
            </div>
          </div>

          {/* Table Surface */}
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs border-collapse">
              <thead>
                <tr className="bg-[#F8FAFC] text-[#64748B] border-b border-[#CBD5E1] uppercase tracking-wider text-[10px]">
                  <th className="py-2.5 px-3 w-12 text-center" title="Include in campaign send">Send</th>
                  <th className="py-2.5 px-3 w-16">Row #</th>
                  <th className="py-2.5 px-3">Full Name</th>
                  <th className="py-2.5 px-3">Email Address</th>
                  <th className="py-2.5 px-3">Status</th>
                  <th className="py-2.5 px-3">Validation Details</th>
                  <th className="py-2.5 px-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#CBD5E1]">
                {isLoadingRows ? (
                  <TableSkeleton rows={6} columns={7} asTableRows />
                ) : stagedRows.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="py-10 px-4 text-center text-[#64748B]">
                      <div className="max-w-sm mx-auto space-y-2">
                        <p className="font-semibold text-[#172E58]">
                          {debouncedSearchQuery || statusFilter !== 'all'
                            ? 'No recipients match your current search or filter.'
                            : 'Recipient list is currently empty.'}
                        </p>
                        <p className="text-[11px]">
                          Use Add Recipient or Import Recipients above to stage contacts for this campaign.
                        </p>
                      </div>
                    </td>
                  </tr>
                ) : (
                stagedRows.map((row) => {
                  const isEligible = row.validation_status === 'valid' || row.validation_status === 'warning';
                  const isMarkedForRemoval = markedDeleteIds.includes(row.id);
                  return (
                    <tr
                      key={row.id}
                      className={`transition-colors ${
                        isMarkedForRemoval
                          ? 'bg-rose-50/60'
                          : !row.is_selected || !isEligible
                          ? 'bg-slate-50/60 opacity-75'
                          : 'hover:bg-slate-50'
                      }`}
                    >
                      <td className="py-2.5 px-3 text-center">
                        <input
                          type="checkbox"
                          checked={row.is_selected}
                          disabled={!isEligible || isUpdatingSelection}
                          onChange={() => handleToggleRowSelection(row)}
                          aria-label={`Include ${row.recipient_name || row.recipient_email || `row ${row.row_number}`} in campaign`}
                          className="w-4 h-4 rounded border-[#CBD5E1] accent-[#1456AD] text-[#1456AD] transition-transform duration-100 checked:scale-105 snpsu-focus-ring cursor-pointer disabled:opacity-30 disabled:cursor-not-allowed"
                        />
                      </td>
                      <td className="py-2.5 px-3 font-mono text-[11px] text-[#64748B]">
                        {row.row_number}
                      </td>
                      <td className="py-2.5 px-3 font-medium text-[#172E58]">
                        {row.recipient_name || (
                          <span className="text-rose-500 italic">[Missing Name]</span>
                        )}
                      </td>
                      <td className="py-2.5 px-3 font-mono text-slate-700">
                        {row.recipient_email || <span className="text-rose-500 italic">[Missing Email]</span>}
                      </td>
                      <td className="py-2.5 px-3">
                        {row.validation_status === 'valid' && (
                          <Badge variant="success">Valid</Badge>
                        )}
                        {row.validation_status === 'warning' && (
                          <Badge variant="info">Warning</Badge>
                        )}
                        {row.validation_status === 'duplicate' && (
                          <Badge variant="warning">Duplicate</Badge>
                        )}
                        {row.validation_status === 'invalid' && (
                          <Badge variant="error">Invalid</Badge>
                        )}
                      </td>
                      <td className="py-2.5 px-3 text-[11px] text-[#64748B]">
                        {row.validation_errors && row.validation_errors.length > 0 ? (
                          <span className={row.validation_status === 'duplicate' ? 'text-amber-700' : 'text-rose-600'}>
                            {row.validation_errors.join(' • ')}
                          </span>
                        ) : (
                          <span className="text-emerald-700 flex items-center gap-1">
                            <CheckCircle2 size={12} /> Clean & verified
                          </span>
                        )}
                      </td>
                      <td className="py-2.5 px-3">
                        <div className="flex items-center justify-end gap-1.5">
                          <input
                            type="checkbox"
                            checked={isMarkedForRemoval}
                            onChange={() => handleToggleMarkDelete(row.id)}
                            title="Select for batch removal"
                            aria-label={`Select ${row.recipient_name || row.recipient_email || `row ${row.row_number}`} for removal`}
                            className="w-3.5 h-3.5 rounded border-[#CBD5E1] accent-rose-600 cursor-pointer"
                          />
                          <button
                            type="button"
                            onClick={() => openEditRecipientModal(row)}
                            title="Edit recipient"
                            aria-label={`Edit ${row.recipient_name || row.recipient_email || `row ${row.row_number}`}`}
                            className="p-1.5 rounded-md text-[#1456AD] hover:bg-[#EBF3FC] transition-colors cursor-pointer"
                          >
                            <Edit3 size={13} />
                          </button>
                          <button
                            type="button"
                            onClick={() => setDeleteConfirm({ isOpen: true, mode: 'single', row })}
                            title="Delete recipient"
                            aria-label={`Delete ${row.recipient_name || row.recipient_email || `row ${row.row_number}`}`}
                            className="p-1.5 rounded-md text-rose-600 hover:bg-rose-50 transition-colors cursor-pointer"
                          >
                            <Trash2 size={13} />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })
                )}
              </tbody>
            </table>
          </div>

          {/* Review Footer Actions */}
          <div className="p-4 border-t border-[#CBD5E1] flex items-center justify-between">
            <Button
              variant="outline"
              size="md"
              icon={<ArrowLeft size={16} />}
              onClick={() => setCurrentStep(3)}
            >
              Back to Summary
            </Button>

            <Button
              variant="primary"
              size="md"
              icon={<ArrowRight size={16} />}
              onClick={() => setCurrentStep(5)}
              className="font-bold"
            >
              Edit Subject &amp; Content
            </Button>
          </div>
        </Card>
      )}

      {/* STEP 5: CAMPAIGN STAGING & MESSAGE EDITOR */}
      {!committedResult && currentStep === 5 && activeBatch && (
        <div className="space-y-6">
          <Card className="bg-[#172E58] text-white border-0 shadow-lg p-6">
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <span className="text-xs font-semibold uppercase tracking-wider text-[#E7C27B] bg-[#C69A4C]/25 px-2.5 py-1 rounded border border-[#C69A4C]/40">
                    Step 5 — Edit Campaign Message &amp; Settings
                  </span>
                  <h3 className="text-base font-bold text-white mt-2">
                    Customize Campaign Title, Subject &amp; Email Body
                  </h3>
                </div>
                {draftRestored && (
                  <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-emerald-500/20 border border-emerald-400/30 text-emerald-200 text-[11px] font-medium">
                    <CheckCircle2 size={12} /> Local Draft Recovered
                  </span>
                )}
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
                <div>
                  <label className="block text-[11px] text-slate-300 mb-1 font-medium">Campaign Title</label>
                  <input
                    type="text"
                    value={campaignTitle}
                    onChange={(e) => setCampaignTitle(e.target.value)}
                    className="w-full bg-white/10 border border-white/20 rounded-lg px-3 py-2.5 text-white placeholder-slate-400 focus:outline-none focus:border-[#C69A4C]"
                    placeholder="e.g. Q1 Product Update Campaign"
                  />
                </div>

                <div>
                  <label className="block text-[11px] text-slate-300 mb-1 font-medium">Starting Template (Optional)</label>
                  <select
                    value={selectedTemplateId}
                    onChange={(e) => {
                      const nextId = e.target.value;
                      setSelectedTemplateId(nextId);
                      if (nextId === 'custom') {
                        setHasCustomEdits(true);
                        if (!campaignSubject) setCampaignSubject('Official Update from SNPSUNEXUS');
                        if (!campaignHtml) {
                          const defaultHtml = '<p>Dear {{recipient_name}},</p><p>We are pleased to share this update with you.</p>';
                          setCampaignHtml(defaultHtml);
                          setCampaignBlocks(parseHtmlToBlocks(defaultHtml).blocks || []);
                        }
                      } else {
                        const chosen = activeTemplates.find((t) => t.id === nextId) || null;
                        if (chosen) applyTemplateToCampaignEditor(chosen);
                      }
                    }}
                    className="w-full bg-[#1F3C73] border border-white/20 rounded-lg px-3 py-2.5 text-white focus:outline-none focus:border-[#C69A4C]"
                  >
                    <option value="custom">Custom Campaign Content (Start from Scratch)</option>
                    {activeTemplates.map((tpl) => (
                      <option key={tpl.id} value={tpl.id}>
                        [{tpl.category}] {tpl.name} (v{tpl.version || 1})
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            </div>
          </Card>

          {templateLoadState.status === 'error' && (
            <StateNotice
              kind="error"
              title="Unable to Load Email Templates"
              message={templateLoadState.error}
              errorCode={templateLoadState.errorCode}
              statusCode={templateLoadState.statusCode}
              onRetry={() => refreshTemplates()}
            />
          )}

          {/* Editable Subject, Body & Live Personalized Preview */}
          <Card>
            <CardHeader
              title={
                selectedTemplate
                  ? `Campaign Message Editor (Based on ${selectedTemplate.name} v${selectedTemplate.version || 1})`
                  : 'Custom Campaign Message Editor'
              }
              subtitle="Supports {{recipient_name}}, {{recipient_email}}, and {{campaign_name}} personalization"
              action={
                hasCustomEdits ? (
                  <Badge variant="info" size="sm">Edited for This Campaign</Badge>
                ) : (
                  <Badge variant="neutral" size="sm">Template Default</Badge>
                )
              }
            />

            <div className="space-y-4 text-xs text-[#1E293B]">
              {unavailableTemplatePlaceholders.length > 0 && (
                <div className="p-3.5 bg-amber-50 border border-amber-200 rounded-lg text-amber-900 flex items-start gap-2.5">
                  <AlertTriangle size={16} className="shrink-0 mt-0.5 text-amber-600" />
                  <div className="space-y-1">
                    <strong className="block text-xs">
                      Personalization Compatibility Warning
                    </strong>
                    <p className="text-[11px] text-amber-800 leading-relaxed">
                      The message contains placeholder(s) not supplied by the two-column recipient import (<code>Full Name</code> &rarr; <code>{'{{recipient_name}}'}</code> and <code>Email Address</code> &rarr; <code>{'{{recipient_email}}'}</code>):
                    </p>
                    <div className="flex flex-wrap gap-1.5 pt-0.5">
                      {unavailableTemplatePlaceholders.map((tok) => (
                        <code
                          key={tok}
                          className="px-1.5 py-0.5 rounded bg-amber-100 border border-amber-300 text-amber-900 font-mono text-[11px]"
                        >
                          {tok}
                        </code>
                      ))}
                    </div>
                  </div>
                </div>
              )}

              <div>
                <label className="block text-[11px] text-[#64748B] font-semibold uppercase tracking-wider mb-1">
                  Email Subject Line (Editable)
                </label>
                <Input
                  value={campaignSubject}
                  onChange={(e) => {
                    setCampaignSubject(e.target.value);
                    setHasCustomEdits(true);
                  }}
                  placeholder="Enter campaign email subject line..."
                />
              </div>

              <div className="grid grid-cols-1 xl:grid-cols-12 gap-5 items-start">
                <div className="xl:col-span-7 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5">
                      <Button
                        variant={contentEditorMode === 'blocks' ? 'primary' : 'outline'}
                        size="sm"
                        icon={<Edit3 size={13} />}
                        onClick={() => setContentEditorMode('blocks')}
                      >
                        Visual Blocks
                      </Button>
                      <Button
                        variant={contentEditorMode === 'html' ? 'primary' : 'outline'}
                        size="sm"
                        icon={<FileCode2 size={13} />}
                        onClick={() => setContentEditorMode('html')}
                      >
                        HTML Source
                      </Button>
                      <Button
                        variant={contentEditorMode === 'text' ? 'primary' : 'outline'}
                        size="sm"
                        icon={<FileText size={13} />}
                        onClick={() => setContentEditorMode('text')}
                      >
                        Plain Text
                      </Button>
                    </div>
                    {selectedTemplate && hasCustomEdits && (
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => applyTemplateToCampaignEditor(selectedTemplate)}
                        className="text-[11px] text-[#64748B]"
                      >
                        Reset to Template Default
                      </Button>
                    )}
                  </div>

                  {contentEditorMode === 'blocks' && (
                    <div className="max-h-[460px] overflow-y-auto pr-1">
                      <BlockBasedEditor
                        blocks={campaignBlocks}
                        onChange={(nextBlocks) => {
                          setCampaignBlocks(nextBlocks);
                          setCampaignHtml(
                            renderBlocksToHtml(nextBlocks, {
                              emailTitle: campaignTitle || campaignSubject || 'SNPSUNEXUS Notification',
                            })
                          );
                          setCampaignText(renderBlocksToText(nextBlocks));
                          setHasCustomEdits(true);
                        }}
                      />
                    </div>
                  )}

                  {contentEditorMode === 'html' && (
                    <textarea
                      value={campaignHtml}
                      onChange={(e) => {
                        setCampaignHtml(e.target.value);
                        setHasCustomEdits(true);
                      }}
                      rows={16}
                      placeholder="<p>Dear {{recipient_name}},</p>..."
                      className="w-full p-3 border border-[#CBD5E1] rounded-lg font-mono text-xs text-[#1E293B] bg-[#F8FAFC] focus:outline-none focus:ring-2 focus:ring-[#1456AD]/30"
                    />
                  )}

                  {contentEditorMode === 'text' && (
                    <textarea
                      value={campaignText}
                      onChange={(e) => {
                        setCampaignText(e.target.value);
                        setHasCustomEdits(true);
                      }}
                      rows={16}
                      placeholder="Dear {{recipient_name}}, ..."
                      className="w-full p-3 border border-[#CBD5E1] rounded-lg font-mono text-xs text-[#1E293B] bg-[#F8FAFC] focus:outline-none focus:ring-2 focus:ring-[#1456AD]/30"
                    />
                  )}
                </div>

                <div className="xl:col-span-5 space-y-2.5">
                  <div className="p-2.5 bg-[#F8FAFC] rounded-lg border border-[#CBD5E1] space-y-1">
                    <span className="text-[10px] font-semibold uppercase tracking-wider text-[#64748B] flex items-center gap-1">
                      <Eye size={12} className="text-[#1456AD]" /> Live Preview ({samplePreviewRecipient.name} &lt;{samplePreviewRecipient.email}&gt;)
                    </span>
                    <p className="text-xs font-semibold text-[#172E58] truncate">
                      {livePersonalizedSubject || '(No subject entered)'}
                    </p>
                  </div>
                  {livePersonalizedHtml ? (
                    <EmailPreviewFrame
                      html={livePersonalizedHtml}
                      title="Bulk Campaign Live Personalized Preview"
                      minHeight={420}
                      maxHeight={420}
                      seamless
                    />
                  ) : (
                    <div className="p-4 bg-white rounded-lg border border-[#CBD5E1] max-h-60 overflow-y-auto font-mono text-xs text-slate-700 whitespace-pre-wrap">
                      {personalizePreviewValue(
                        campaignText || 'Enter message content on the left to preview.',
                        samplePreviewRecipient.name,
                        samplePreviewRecipient.email,
                        campaignTitle
                      )}
                    </div>
                  )}
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 pt-4 border-t border-[#CBD5E1]">
                <Button
                  variant="outline"
                  size="md"
                  icon={<ArrowLeft size={16} />}
                  onClick={() => setCurrentStep(4)}
                >
                  Back to Recipient Review
                </Button>

                <Button
                  variant="gold"
                  size="lg"
                  icon={<Send size={17} />}
                  iconPosition="right"
                  onClick={() => setIsConfirmationModalOpen(true)}
                  className="font-bold shadow-md"
                  data-testid="bulk-review-send-btn"
                >
                  Preview &amp; Send Bulk Emails
                </Button>
              </div>
            </div>
          </Card>
        </div>
      )}

      {/* STEP 6: FINAL REVIEW & COMMITMENT CONFIRMATION MODAL */}
      <Modal
        isOpen={isConfirmationModalOpen}
        onClose={() => !isCommitting && setIsConfirmationModalOpen(false)}
        title="Confirm & Send Bulk Emails"
        subtitle="Verify recipients, email subject, template snapshot, sending duration, and provider quota before sending"
        maxWidth="lg"
        headerVariant="navy"
        footer={
          <div className="flex flex-col-reverse sm:flex-row items-stretch sm:items-center justify-end gap-2 w-full">
            <Button
              variant="outline"
              size="md"
              disabled={isCommitting}
              onClick={() => setIsConfirmationModalOpen(false)}
            >
              Back to Editing
            </Button>
            <Button
              variant="primary"
              size="md"
              isLoading={isCommitting && commitActionMode === 'ready'}
              loadingText="Saving Ready..."
              disabled={isCommitting}
              onClick={() => handleConfirmCommit(false)}
              className="font-bold bg-[#1456AD]"
            >
              Save Campaign for Later
            </Button>
            <Button
              variant="gold"
              size="md"
              icon={<Send size={15} />}
              isLoading={isCommitting && commitActionMode === 'start'}
              loadingText="Starting Queue..."
              disabled={isCommitting}
              onClick={() => handleConfirmCommit(true)}
              data-testid="bulk-send-emails-btn"
              className="font-bold"
            >
              Send Bulk Emails
            </Button>
          </div>
        }
      >
        <div className="space-y-4 text-xs text-[#1E293B]">
          <div className="p-4 bg-[#F8FAFC] border border-[#CBD5E1] rounded-[10px] grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <span className="text-[#64748B] block text-[11px]">Campaign Name:</span>
              <strong className="text-[#172E58]">{campaignTitle}</strong>
            </div>
            <div>
              <span className="text-[#64748B] block text-[11px]">Email Subject:</span>
              <strong className="text-[#1456AD] break-words">
                {campaignSubject || selectedTemplate?.subject || '(Not set)'}
              </strong>
            </div>
            <div>
              <span className="text-[#64748B] block text-[11px]">Selected Email Template:</span>
              <strong className="text-[#172E58]">
                {selectedTemplate
                  ? `${selectedTemplate.name} (v${selectedTemplate.version || 1})`
                  : 'Custom Edited Content'}
              </strong>
            </div>
            <div>
              <span className="text-[#64748B] block text-[11px]">Estimated Sending Duration:</span>
              <strong className="text-[#172E58] inline-flex items-center gap-1">
                <Clock size={12} className="text-[#C69A4C]" />
                {formatBulkEta(activeBatch?.selected_count || 0)} (5s mandatory delay)
              </strong>
            </div>
            <div className="sm:col-span-2 grid grid-cols-2 sm:grid-cols-4 gap-2 pt-2 border-t border-slate-200">
              <div className="p-2 rounded bg-white border border-slate-200">
                <span className="text-[10px] text-[#64748B] block">Total Recipients</span>
                <strong className="text-sm text-[#172E58]">{activeBatch?.total_rows || 0}</strong>
              </div>
              <div className="p-2 rounded bg-white border border-emerald-200">
                <span className="text-[10px] text-emerald-700 block">Valid / Selected</span>
                <strong className="text-sm text-emerald-700">
                  {activeBatch?.valid_count || 0} / {activeBatch?.selected_count || 0}
                </strong>
              </div>
              <div className="p-2 rounded bg-white border border-amber-200">
                <span className="text-[10px] text-amber-700 block">Duplicates</span>
                <strong className="text-sm text-amber-700">{activeBatch?.duplicate_count || 0}</strong>
              </div>
              <div className="p-2 rounded bg-white border border-rose-200">
                <span className="text-[10px] text-rose-700 block">Invalid</span>
                <strong className="text-sm text-rose-700">{activeBatch?.invalid_count || 0}</strong>
              </div>
            </div>
            <div className="sm:col-span-2 pt-1 text-[11px] text-[#64748B]">
              <strong>Applicable Provider Sending Quota:</strong> Standard Gmail (~500/rolling 24h) or Google Workspace (~2,000/rolling 24h). Auto-pauses cleanly on provider limit errors without marking remaining recipients failed.
            </div>
          </div>

          {(activeBatch?.selected_count || 0) >= 450 && (
            <div className="p-3 bg-amber-50 border border-amber-200 rounded-lg text-amber-950 text-xs flex items-start gap-2">
              <AlertTriangle size={16} className="shrink-0 mt-0.5 text-amber-600" />
              <div>
                <strong className="block">Gmail Daily Sending Quota Advisory ({activeBatch?.selected_count} Recipients)</strong>
                <p className="text-[11px] text-amber-900 mt-0.5">
                  Standard personal Gmail accounts are capped near ~500 emails per rolling 24h window (Google Workspace: ~2,000). If the provider returns a daily limit error mid-campaign, the worker automatically pauses the campaign in <strong>Daily Sending Limit Reached</strong> state while preserving all remaining recipients safely as <code>Pending</code>.
                </p>
              </div>
            </div>
          )}

          {unavailableTemplatePlaceholders.length > 0 && (
            <div className="p-3 bg-amber-50 border border-amber-200 rounded-lg text-amber-900 text-xs flex items-start gap-2">
              <AlertTriangle size={15} className="shrink-0 mt-0.5 text-amber-600" />
              <div>
                <strong className="block">Content Uses Unavailable Placeholders</strong>
                <p className="text-[11px] text-amber-800 mt-0.5">
                  Missing from 2-column recipient import: <strong>{unavailableTemplatePlaceholders.join(', ')}</strong>. Imported recipients provide only Full Name and Email Address.
                </p>
              </div>
            </div>
          )}

          <div className="space-y-2 p-3 bg-[#EBF3FC] border border-[#1456AD]/20 rounded-lg text-[#172E58] text-xs">
            <div className="flex items-center gap-2 font-bold text-[#1456AD]">
              <ShieldCheck size={16} />
              <span>Snapshot &amp; Queue Persistence Guarantee</span>
            </div>
            <ul className="list-disc list-inside space-y-1 text-[11px] text-slate-700">
              <li>Your customized subject, HTML body, and plain-text fallback are persisted into PostgreSQL and locked against accidental mutation once sending starts.</li>
              <li><strong>Save Campaign for Later</strong> lets you add, import, edit, or remove recipients in Sending Queue before sending starts.</li>
              <li><strong>Send Bulk Emails</strong> immediately queues the campaign and runs sequential 5-second SMTP dispatch.</li>
            </ul>
          </div>
        </div>
      </Modal>
      {/* Add / Edit Staged Recipient Modal */}
      <Modal
        isOpen={recipientModal.isOpen}
        onClose={() => !isMutatingRows && setRecipientModal((p) => ({ ...p, isOpen: false }))}
        title={recipientModal.mode === 'add' ? 'Add Recipient' : 'Edit Recipient'}
        subtitle="Manage recipient Full Name and Email Address before campaign staging"
        maxWidth="md"
        footer={
          <div className="flex items-center justify-end gap-2 w-full">
            <Button
              variant="outline"
              size="sm"
              disabled={isMutatingRows}
              onClick={() => setRecipientModal((p) => ({ ...p, isOpen: false }))}
            >
              Cancel
            </Button>
            <Button
              variant="primary"
              size="sm"
              isLoading={isMutatingRows}
              onClick={handleSaveRecipientModal}
            >
              {recipientModal.mode === 'add' ? 'Add Recipient' : 'Save Changes'}
            </Button>
          </div>
        }
      >
        <div className="space-y-3">
          <Input
            label="Full Name"
            placeholder="e.g. Adarsh Kumar"
            value={recipientModal.name}
            onChange={(e) => setRecipientModal((p) => ({ ...p, name: e.target.value, error: undefined }))}
          />
          <Input
            label="Email Address"
            type="email"
            placeholder="recipient@example.com"
            value={recipientModal.email}
            onChange={(e) => setRecipientModal((p) => ({ ...p, email: e.target.value, error: undefined }))}
          />
          {recipientModal.error && (
            <p className="text-xs text-rose-600 font-medium">{recipientModal.error}</p>
          )}
        </div>
      </Modal>

      {/* Delete / Clear Recipients Confirmation Modal */}
      <Modal
        isOpen={deleteConfirm.isOpen}
        onClose={() => !isMutatingRows && setDeleteConfirm((p) => ({ ...p, isOpen: false }))}
        title={
          deleteConfirm.mode === 'clear'
            ? 'Clear Recipient List'
            : deleteConfirm.mode === 'selected'
            ? `Remove ${markedDeleteIds.length} Selected Recipients`
            : 'Delete Recipient'
        }
        subtitle="Confirm recipient list modification before proceeding"
        maxWidth="sm"
        footer={
          <div className="flex items-center justify-end gap-2 w-full">
            <Button
              variant="outline"
              size="sm"
              disabled={isMutatingRows}
              onClick={() => setDeleteConfirm((p) => ({ ...p, isOpen: false }))}
            >
              Cancel
            </Button>
            <Button
              variant="danger"
              size="sm"
              isLoading={isMutatingRows}
              onClick={handleConfirmDeleteAction}
            >
              {deleteConfirm.mode === 'clear' ? 'Clear All' : 'Confirm Delete'}
            </Button>
          </div>
        }
      >
        <p className="text-xs text-[#1E293B] leading-relaxed">
          {deleteConfirm.mode === 'clear'
            ? `Remove all ${activeBatch?.total_rows || 0} recipients from this staged list? Your current import workspace will remain open so you can add or import new recipients.`
            : deleteConfirm.mode === 'selected'
            ? `Remove ${markedDeleteIds.length} selected recipient(s) from this staged campaign list?`
            : `Remove "${deleteConfirm.row?.recipient_name || deleteConfirm.row?.recipient_email}" from this staged campaign list?`}
        </p>
      </Modal>
    </div>
  );
};

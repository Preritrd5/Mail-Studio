import React, { useState, useEffect } from 'react';
import {
  Eye,
  Edit3,
  Save,
  RotateCcw,
  Lock,
  CopyPlus,
  AlertTriangle,
  FileCode2,
  FileText,
  Layers,
} from 'lucide-react';
import { Modal } from '../common/Modal';
import { Button } from '../common/Button';
import { Input } from '../common/Input';
import { Badge } from '../common/Badge';
import { EmailPreviewFrame } from '../common/EmailPreviewFrame';
import { BlockBasedEditor } from '../templates/BlockBasedEditor';
import { queueService, QueueCampaign, QueueRecipient } from '../../services/queueService';
import { useApp } from '../../context/AppContext';
import { useAuth } from '../../context/AuthContext';
import { renderBlocksToHtml, renderBlocksToText } from '../../services/templateHtmlGenerator';
import { parseHtmlToBlocks } from '../../services/templateHtmlParser';
import { IndexedDbDraftStore } from '../../services/indexedDbDraftStore';
import { EmailBlock } from '../../types';

interface CampaignContentModalProps {
  isOpen: boolean;
  onClose: () => void;
  campaign: QueueCampaign;
  sampleRecipients: QueueRecipient[];
  initialEditMode?: boolean;
  onCampaignUpdated: (updatedCampaign: QueueCampaign) => Promise<void> | void;
}

export const CampaignContentModal: React.FC<CampaignContentModalProps> = ({
  isOpen,
  onClose,
  campaign,
  sampleRecipients,
  initialEditMode = false,
  onCampaignUpdated,
}) => {
  const { templates, addToast } = useApp();
  const { user } = useAuth();

  const isLocked = Boolean(
    campaign.snapshot_locked_at ||
      campaign.status === 'running' ||
      (campaign.sent_count || 0) > 0
  );

  const [mode, setMode] = useState<'view' | 'edit'>(initialEditMode && !isLocked ? 'edit' : 'view');
  const [editorTab, setEditorTab] = useState<'preview' | 'blocks' | 'html' | 'text'>('preview');

  const [campaignName, setCampaignName] = useState(campaign.campaign_name);
  const [subject, setSubject] = useState(campaign.subject || '');
  const [htmlContent, setHtmlContent] = useState(
    campaign.html_content || campaign.template_snapshot?.html_content || ''
  );
  const [textContent, setTextContent] = useState(
    campaign.text_content || campaign.template_snapshot?.text_content || ''
  );
  const [selectedTemplateId, setSelectedTemplateId] = useState(campaign.template_id || '');
  const [blocks, setBlocks] = useState<EmailBlock[]>([]);

  const [previewHtml, setPreviewHtml] = useState('');
  const [previewSubject, setPreviewSubject] = useState('');
  const [previewRecipientName, setPreviewRecipientName] = useState('');
  const [previewRecipientEmail, setPreviewRecipientEmail] = useState('');
  const [selectedPreviewRecipId, setSelectedPreviewRecipId] = useState('');
  const [loadingPreview, setLoadingPreview] = useState(false);

  const [isSaving, setIsSaving] = useState(false);
  const [isCloning, setIsCloning] = useState(false);

  // Sync modal state when opened or campaign changes
  useEffect(() => {
    if (!isOpen) return;
    const baseHtml = campaign.html_content || campaign.template_snapshot?.html_content || '';
    const baseText = campaign.text_content || campaign.template_snapshot?.text_content || '';
    setCampaignName(campaign.campaign_name);
    setSubject(campaign.subject || '');
    setHtmlContent(baseHtml);
    setTextContent(baseText);
    setSelectedTemplateId(campaign.template_id || '');
    setMode(initialEditMode && !isLocked ? 'edit' : 'view');
    setEditorTab(initialEditMode && !isLocked ? 'blocks' : 'preview');

    const storedBlocks = campaign.template_snapshot?.blocks;
    if (Array.isArray(storedBlocks) && storedBlocks.length > 0) {
      setBlocks(storedBlocks);
    } else if (baseHtml) {
      const parsed = parseHtmlToBlocks(baseHtml);
      setBlocks(parsed.blocks || []);
    } else {
      setBlocks([]);
    }

    if (user?.id) {
      void IndexedDbDraftStore.loadDraft<{
        campaignName: string;
        subject: string;
        htmlContent: string;
        textContent: string;
      }>(user.id, `campaign_edit_${campaign.id}`).then((saved) => {
        if (!saved?.value || isLocked) return;
        setCampaignName(saved.value.campaignName || campaign.campaign_name);
        setSubject(saved.value.subject || campaign.subject || '');
        setHtmlContent(saved.value.htmlContent || baseHtml);
        setTextContent(saved.value.textContent || baseText);
      });
    }
  }, [isOpen, campaign, initialEditMode, isLocked, user?.id]);

  // Save unsaved edits locally to IndexedDB
  useEffect(() => {
    if (!isOpen || mode !== 'edit' || !user?.id || isLocked) return;
    void IndexedDbDraftStore.saveDraft(user.id, `campaign_edit_${campaign.id}`, {
      campaignName,
      subject,
      htmlContent,
      textContent,
    });
  }, [isOpen, mode, user?.id, isLocked, campaign.id, campaignName, subject, htmlContent, textContent]);

  // Render live personalized preview from backend rendering engine
  useEffect(() => {
    if (!isOpen) return;
    let active = true;
    setLoadingPreview(true);

    const timer = window.setTimeout(() => {
      void queueService
        .previewCampaignContent(campaign.id, {
          campaign_name: campaignName,
          subject,
          html_content: htmlContent,
          text_content: textContent,
          recipient_id: selectedPreviewRecipId || undefined,
        })
        .then((res) => {
          if (!active) return;
          setPreviewHtml(res.rendered_html);
          setPreviewSubject(res.rendered_subject);
          setPreviewRecipientName(res.preview_recipient.name);
          setPreviewRecipientEmail(res.preview_recipient.email);
        })
        .catch(() => {
          if (!active) return;
          setPreviewHtml(htmlContent);
          setPreviewSubject(subject);
        })
        .finally(() => {
          if (active) setLoadingPreview(false);
        });
    }, 180);

    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [isOpen, campaign.id, campaignName, subject, htmlContent, textContent, selectedPreviewRecipId]);

  const handleBlocksChange = (nextBlocks: EmailBlock[]) => {
    setBlocks(nextBlocks);
    setHtmlContent(renderBlocksToHtml(nextBlocks, { emailTitle: subject || 'SNPSUNEXUS Notification' }));
    setTextContent(renderBlocksToText(nextBlocks));
  };

  const handleApplyTemplate = (tplId: string) => {
    setSelectedTemplateId(tplId);
    const tpl = templates.find((t) => t.id === tplId);
    if (!tpl) return;
    setSubject(tpl.subject || '');
    setHtmlContent(tpl.html_content || '');
    setTextContent(tpl.text_content || '');
    if (tpl.html_content) {
      const parsed = parseHtmlToBlocks(tpl.html_content);
      setBlocks(parsed.blocks || []);
    }
  };

  const handleSave = async () => {
    if (isSaving) return;
    setIsSaving(true);
    try {
      const updated = await queueService.updateCampaignContent(campaign.id, {
        campaign_name: campaignName,
        subject,
        html_content: htmlContent,
        text_content: textContent,
        template_id: selectedTemplateId || null,
        blocks: blocks.length > 0 ? blocks : undefined,
      });
      if (user?.id) {
        await IndexedDbDraftStore.removeDraft(user.id, `campaign_edit_${campaign.id}`);
      }
      addToast({
        type: 'success',
        title: 'Campaign Content Saved',
        message: `Saved updated subject & message (Revision ${updated.content_version || 1}).`,
      });
      setMode('view');
      await onCampaignUpdated(updated);
    } catch (err: any) {
      addToast({
        type: 'error',
        title: 'Save Failed',
        message: err?.message || 'Unable to save campaign content.',
      });
    } finally {
      setIsSaving(false);
    }
  };

  const handleDiscard = async () => {
    const baseHtml = campaign.html_content || campaign.template_snapshot?.html_content || '';
    const baseText = campaign.text_content || campaign.template_snapshot?.text_content || '';
    setCampaignName(campaign.campaign_name);
    setSubject(campaign.subject || '');
    setHtmlContent(baseHtml);
    setTextContent(baseText);
    if (user?.id) {
      await IndexedDbDraftStore.removeDraft(user.id, `campaign_edit_${campaign.id}`);
    }
    setMode('view');
    setEditorTab('preview');
  };

  const handleCreateRevisionForRemaining = async () => {
    if (isCloning) return;
    setIsCloning(true);
    try {
      const created = await queueService.cloneCampaignRevision(campaign.id, {
        campaign_name: `${campaignName} (Revision)`,
        subject,
        html_content: htmlContent,
        text_content: textContent,
        template_id: selectedTemplateId || null,
      });
      addToast({
        type: 'success',
        title: 'New Campaign Revision Created',
        message: `Created "${created.campaign_name}" with ${created.pending_count} remaining recipient(s).`,
      });
      await onCampaignUpdated(created);
      onClose();
    } catch (err: any) {
      addToast({
        type: 'error',
        title: 'Revision Failed',
        message: err?.message || 'Unable to create revision campaign.',
      });
    } finally {
      setIsCloning(false);
    }
  };

  const missingStoredContent = !htmlContent.trim() && !textContent.trim();

  return (
    <Modal
      isOpen={isOpen}
      onClose={() => !isSaving && !isCloning && onClose()}
      title={mode === 'edit' ? `Edit Campaign Content: ${campaign.campaign_name}` : `Campaign Details & Stored Content`}
      subtitle={`Template v${campaign.template_version || 1} • Content Rev ${campaign.content_version || 1}`}
      maxWidth="4xl"
      footer={
        <div className="flex flex-wrap items-center justify-between gap-2 w-full">
          <div className="flex items-center gap-2">
            {isLocked ? (
              <Badge variant="navy" size="sm">
                <Lock size={11} className="mr-1 inline" /> Immutable Snapshot Locked
              </Badge>
            ) : (
              <Badge variant="info" size="sm">Editable Until First Send</Badge>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {mode === 'view' && !isLocked && (
              <Button variant="gold" size="sm" icon={<Edit3 size={14} />} onClick={() => setMode('edit')}>
                Edit Campaign Content
              </Button>
            )}
            {mode === 'edit' && (
              <>
                <Button variant="outline" size="sm" icon={<RotateCcw size={14} />} onClick={() => void handleDiscard()}>
                  Discard Changes
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  icon={<Save size={14} />}
                  isLoading={isSaving}
                  loadingText="Saving..."
                  onClick={() => void handleSave()}
                >
                  Save Changes
                </Button>
              </>
            )}
            {isLocked && campaign.pending_count > 0 && (
              <Button
                variant="outline"
                size="sm"
                icon={<CopyPlus size={14} />}
                isLoading={isCloning}
                loadingText="Creating Revision..."
                onClick={() => void handleCreateRevisionForRemaining()}
              >
                Create Revision for Remaining ({campaign.pending_count})
              </Button>
            )}
            <Button variant="outline" size="sm" onClick={onClose}>
              Close
            </Button>
          </div>
        </div>
      }
    >
      <div className="space-y-4 text-xs text-[#1E293B]">
        {missingStoredContent && (
          <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 flex items-start gap-2">
            <AlertTriangle size={16} className="shrink-0 mt-0.5 text-rose-600" />
            <div>
              <strong>Data Integrity Warning:</strong> Stored HTML and plain-text content could not be found on this campaign snapshot. SNPSUNEXUS will not substitute an unrelated generic template.
            </div>
          </div>
        )}

        {/* Campaign Metadata Grid */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 p-3 bg-[#F8FAFC] border border-[#CBD5E1] rounded-xl">
          <div>
            <span className="text-[11px] text-[#64748B] block">Created</span>
            <strong>{new Date(campaign.created_at).toLocaleString()}</strong>
          </div>
          <div>
            <span className="text-[11px] text-[#64748B] block">Started</span>
            <strong>{campaign.started_at ? new Date(campaign.started_at).toLocaleString() : 'Not started'}</strong>
          </div>
          <div>
            <span className="text-[11px] text-[#64748B] block">Completed / Paused</span>
            <strong>
              {campaign.completed_at
                ? new Date(campaign.completed_at).toLocaleString()
                : campaign.paused_at
                ? new Date(campaign.paused_at).toLocaleString()
                : 'In progress'}
            </strong>
          </div>
          <div>
            <span className="text-[11px] text-[#64748B] block">Template Version</span>
            <strong>{campaign.template_snapshot?.name || 'Custom'} (v{campaign.template_version || 1})</strong>
          </div>
        </div>

        {/* Editable Header Fields */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          <Input
            label="Campaign Name"
            value={campaignName}
            disabled={mode !== 'edit'}
            onChange={(e) => setCampaignName(e.target.value)}
          />
          <Input
            label="Email Subject Line"
            value={subject}
            disabled={mode !== 'edit'}
            onChange={(e) => setSubject(e.target.value)}
          />
        </div>

        {mode === 'edit' && (
          <div>
            <label className="block text-xs font-semibold text-[#172E58] mb-1">
              Load From Saved Email Template (Optional)
            </label>
            <select
              value={selectedTemplateId}
              onChange={(e) => handleApplyTemplate(e.target.value)}
              className="w-full h-9 px-3 rounded-[10px] border border-[#CBD5E1] text-xs bg-white text-[#1E293B]"
            >
              <option value="">-- Keep current custom content --</option>
              {templates
                .filter((t) => t.is_active !== false && !t.archived_at)
                .map((tpl) => (
                  <option key={tpl.id} value={tpl.id}>
                    [{tpl.category}] {tpl.name} (v{tpl.version || 1})
                  </option>
                ))}
            </select>
          </div>
        )}

        {/* Mode Tabs */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#CBD5E1] pb-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => setEditorTab('preview')}
              className={`px-3 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 cursor-pointer ${
                editorTab === 'preview' ? 'bg-[#172E58] text-white' : 'bg-[#F4F6FA] text-[#64748B]'
              }`}
            >
              <Eye size={13} /> Live Preview
            </button>
            {mode === 'edit' && (
              <button
                type="button"
                onClick={() => setEditorTab('blocks')}
                className={`px-3 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 cursor-pointer ${
                  editorTab === 'blocks' ? 'bg-[#172E58] text-white' : 'bg-[#F4F6FA] text-[#64748B]'
                }`}
              >
                <Layers size={13} /> Visual Blocks
              </button>
            )}
            <button
              type="button"
              onClick={() => setEditorTab('html')}
              className={`px-3 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 cursor-pointer ${
                editorTab === 'html' ? 'bg-[#172E58] text-white' : 'bg-[#F4F6FA] text-[#64748B]'
              }`}
            >
              <FileCode2 size={13} /> HTML Content
            </button>
            <button
              type="button"
              onClick={() => setEditorTab('text')}
              className={`px-3 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 cursor-pointer ${
                editorTab === 'text' ? 'bg-[#172E58] text-white' : 'bg-[#F4F6FA] text-[#64748B]'
              }`}
            >
              <FileText size={13} /> Plain-Text Fallback
            </button>
          </div>

          {sampleRecipients.length > 0 && editorTab === 'preview' && (
            <select
              aria-label="Preview personalization for recipient"
              value={selectedPreviewRecipId}
              onChange={(e) => setSelectedPreviewRecipId(e.target.value)}
              className="h-8 px-2.5 rounded-lg border border-[#CBD5E1] text-[11px] bg-white text-[#172E58]"
            >
              {sampleRecipients.slice(0, 25).map((r) => (
                <option key={r.id} value={r.id}>
                  Preview as: {r.recipient_name} ({r.recipient_email})
                </option>
              ))}
            </select>
          )}
        </div>

        {/* Tab Views */}
        {editorTab === 'preview' && (
          <div className="space-y-3">
            <div className="p-3 bg-[#F8FAFC] border border-[#CBD5E1] rounded-lg space-y-1">
              <div className="text-[11px] text-[#64748B]">
                Preview Recipient: <strong className="text-[#172E58]">{previewRecipientName} &lt;{previewRecipientEmail}&gt;</strong>
                {loadingPreview && <span className="ml-2 text-[#1456AD]">Rendering...</span>}
              </div>
              <div className="text-xs font-semibold text-[#172E58]">
                Rendered Subject: {previewSubject || subject}
              </div>
            </div>
            <EmailPreviewFrame
              html={previewHtml || htmlContent}
              title="Campaign Stored Content Preview"
              minHeight={420}
              maxHeight={520}
              seamless
            />
          </div>
        )}

        {editorTab === 'blocks' && mode === 'edit' && (
          <div className="max-h-[480px] overflow-y-auto pr-1">
            <BlockBasedEditor blocks={blocks} onChange={handleBlocksChange} />
          </div>
        )}

        {editorTab === 'html' && (
          <textarea
            value={htmlContent}
            readOnly={mode !== 'edit'}
            onChange={(e) => setHtmlContent(e.target.value)}
            className="w-full h-80 p-3 font-mono text-xs border border-[#CBD5E1] rounded-xl bg-white text-[#1E293B]"
          />
        )}

        {editorTab === 'text' && (
          <textarea
            value={textContent}
            readOnly={mode !== 'edit'}
            onChange={(e) => setTextContent(e.target.value)}
            className="w-full h-64 p-3 font-mono text-xs border border-[#CBD5E1] rounded-xl bg-white text-[#1E293B]"
          />
        )}
      </div>
    </Modal>
  );
};

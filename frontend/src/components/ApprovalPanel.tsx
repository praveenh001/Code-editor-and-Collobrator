import React, { useEffect, useState } from 'react';
import { DiffEditor } from '@monaco-editor/react';
import {
  Check,
  X,
  AlertTriangle,
  GitPullRequest,
  FilePlus,
  FolderPlus,
  Edit,
  Trash2,
  FileText,
} from 'lucide-react';
import { Proposal } from '../types';
import { getLanguageFromFileName } from '../utils/fileSystem';

interface ApprovalPanelProps {
  proposals: Proposal[];
  /** current shared content of each file, keyed by path */
  currentContent: { [path: string]: string | undefined };
  theme: string;
  onApprove: (proposalId: string) => void;
  onReject: (proposalId: string) => void;
  onClose: () => void;
}

const getProposalBadge = (p: Proposal) => {
  if (p.kind !== 'file-op') {
    return {
      label: 'Edit',
      className: 'bg-gray-100 text-gray-700',
      icon: <FileText className="w-3 h-3" />,
    };
  }
  switch (p.operation) {
    case 'create-file':
      return {
        label: 'New File',
        className: 'bg-green-100 text-green-700',
        icon: <FilePlus className="w-3 h-3" />,
      };
    case 'create-folder':
      return {
        label: 'New Folder',
        className: 'bg-blue-100 text-blue-700',
        icon: <FolderPlus className="w-3 h-3" />,
      };
    case 'rename-item':
      return {
        label: 'Rename',
        className: 'bg-amber-100 text-amber-800',
        icon: <Edit className="w-3 h-3" />,
      };
    case 'delete-item':
      return {
        label: 'Delete',
        className: 'bg-red-100 text-red-700',
        icon: <Trash2 className="w-3 h-3" />,
      };
    default:
      return {
        label: 'File Op',
        className: 'bg-gray-100 text-gray-700',
        icon: <FileText className="w-3 h-3" />,
      };
  }
};

const describeProposal = (p: Proposal): string => {
  if (p.kind !== 'file-op') return p.fileName;
  switch (p.operation) {
    case 'rename-item':
      return `${p.oldPath} → ${p.newPath}`;
    default:
      return p.fileName;
  }
};

const ApprovalPanel: React.FC<ApprovalPanelProps> = ({
  proposals, currentContent, theme, onApprove, onReject, onClose,
}) => {
  const [selectedId, setSelectedId] = useState<string | null>(null);

  // keep a valid selection as the queue changes
  useEffect(() => {
    if (!proposals.find((p) => p.id === selectedId)) {
      setSelectedId(proposals[0]?.id ?? null);
    }
  }, [proposals, selectedId]);

  const selected = proposals.find((p) => p.id === selectedId) || null;
  const isFileOp = selected?.kind === 'file-op';
  const original = selected ? currentContent[selected.fileName] ?? '' : '';
  // If the shared file changed after the proposer started, the diff may include
  // changes the proposer didn't intend (approving would overwrite them).
  const isStale = !!selected && !isFileOp && selected.baseContent !== original;

  return (
    <div className="fixed inset-0 z-50 bg-black bg-opacity-60 flex items-center justify-center p-4">
      <div className="bg-white rounded-lg shadow-xl w-full max-w-6xl h-[85vh] flex flex-col overflow-hidden">
        <div className="px-4 py-3 border-b border-gray-200 flex items-center justify-between">
          <div className="flex items-center gap-2 font-semibold text-gray-800">
            <GitPullRequest className="w-5 h-5" />
            Review changes
            <span className="text-sm font-normal text-gray-500">
              ({proposals.length} pending)
            </span>
          </div>
          <button onClick={onClose} className="p-1 hover:bg-gray-100 rounded" title="Close">
            <X className="w-5 h-5" />
          </button>
        </div>

        {proposals.length === 0 ? (
          <div className="flex-1 flex items-center justify-center text-gray-500">
            No pending changes. You're all caught up.
          </div>
        ) : (
          <div className="flex-1 flex overflow-hidden">
            <div className="w-72 border-r border-gray-200 overflow-y-auto">
              {proposals.map((p) => {
                const badge = getProposalBadge(p);
                return (
                  <button
                    key={p.id}
                    onClick={() => setSelectedId(p.id)}
                    className={`w-full text-left px-3 py-2.5 border-b border-gray-100 hover:bg-gray-50 ${
                      p.id === selectedId ? 'bg-blue-50' : ''
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2 mb-1">
                      <span
                        className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-semibold ${badge.className}`}
                      >
                        {badge.icon}
                        {badge.label}
                      </span>
                      <span className="text-[11px] text-gray-400 truncate">
                        from {p.fromName}
                      </span>
                    </div>
                    <div className="text-sm font-medium text-gray-800 truncate">
                      {describeProposal(p)}
                    </div>
                  </button>
                );
              })}
            </div>

            <div className="flex-1 flex flex-col overflow-hidden">
              {selected && (
                <>
                  <div className="px-4 py-2 border-b border-gray-200 flex items-center justify-between gap-3">
                    <div className="text-sm text-gray-700 truncate">
                      <span className="font-semibold">{selected.fromName}</span>{' '}
                      {!isFileOp && (
                        <>
                          proposes changes to{' '}
                          <span className="font-mono">{selected.fileName}</span>
                        </>
                      )}
                      {selected.operation === 'create-file' && (
                        <>
                          requests to create file{' '}
                          <span className="font-mono">{selected.fileName}</span>
                        </>
                      )}
                      {selected.operation === 'create-folder' && (
                        <>
                          requests to create folder{' '}
                          <span className="font-mono">{selected.fileName}</span>
                        </>
                      )}
                      {selected.operation === 'rename-item' && (
                        <>
                          requests to rename {selected.itemType || 'item'}{' '}
                          <span className="font-mono">{selected.oldPath}</span> →{' '}
                          <span className="font-mono">{selected.newPath}</span>
                        </>
                      )}
                      {selected.operation === 'delete-item' && (
                        <>
                          requests to delete {selected.itemType || 'item'}{' '}
                          <span className="font-mono">{selected.fileName}</span>
                        </>
                      )}
                    </div>
                    <div className="flex gap-2 shrink-0">
                      <button
                        onClick={() => onReject(selected.id)}
                        className="px-3 py-1 text-sm bg-red-500 hover:bg-red-600 text-white rounded flex items-center gap-1"
                      >
                        <X className="w-4 h-4" /> Reject
                      </button>
                      <button
                        onClick={() => onApprove(selected.id)}
                        className="px-3 py-1 text-sm bg-green-600 hover:bg-green-700 text-white rounded flex items-center gap-1"
                      >
                        <Check className="w-4 h-4" /> Approve
                      </button>
                    </div>
                  </div>

                  {isStale && (
                    <div className="px-4 py-2 bg-yellow-50 border-b border-yellow-200 text-xs text-yellow-800 flex items-center gap-2">
                      <AlertTriangle className="w-4 h-4 shrink-0" />
                      The shared file changed after this was submitted. Approving replaces the
                      whole file, so changes made since then may be overwritten.
                    </div>
                  )}

                  {selected.operation === 'delete-item' && selected.itemType === 'folder' && (
                    <div className="px-4 py-2 bg-red-50 border-b border-red-200 text-xs text-red-800 flex items-center gap-2">
                      <AlertTriangle className="w-4 h-4 shrink-0" />
                      Approving deletes this folder and all files/subfolders inside it.
                    </div>
                  )}

                  {!isFileOp ||
                  selected.operation === 'create-file' ||
                  (selected.operation === 'delete-item' && selected.itemType === 'file') ? (
                    <>
                      <div className="flex-1">
                        <DiffEditor
                          key={selected.id}
                          height="100%"
                          language={getLanguageFromFileName(selected.fileName)}
                          original={
                            selected.operation === 'create-file'
                              ? ''
                              : selected.operation === 'delete-item'
                              ? currentContent[selected.fileName] ?? selected.content ?? ''
                              : original
                          }
                          modified={
                            selected.operation === 'delete-item'
                              ? ''
                              : selected.content ?? ''
                          }
                          theme={theme}
                          keepCurrentOriginalModel
                          keepCurrentModifiedModel
                          options={{
                            readOnly: true,
                            renderSideBySide: true,
                            useInlineViewWhenSpaceIsLimited: false,
                            automaticLayout: true,
                            minimap: { enabled: false },
                            scrollBeyondLastLine: false,
                            fontSize: 13,
                          }}
                        />
                      </div>
                      <div className="px-4 py-1 text-xs text-gray-500 border-t border-gray-200">
                        {selected.operation === 'create-file'
                          ? 'New empty or initial file to be created'
                          : selected.operation === 'delete-item'
                          ? 'Left: file to be deleted · Right: removed'
                          : 'Left: current shared file · Right: proposed version'}
                      </div>
                    </>
                  ) : (
                    <div className="flex-1 flex items-center justify-center p-8 bg-gray-50">
                      <div className="max-w-lg w-full bg-white border border-gray-200 rounded-xl p-6 shadow-sm space-y-4">
                        <div className="flex items-center gap-3">
                          <span
                            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-semibold ${
                              getProposalBadge(selected).className
                            }`}
                          >
                            {getProposalBadge(selected).icon}
                            {getProposalBadge(selected).label}
                          </span>
                          <span className="text-sm text-gray-500">
                            Requested by <strong className="text-gray-800">{selected.fromName}</strong>
                          </span>
                        </div>

                        {selected.operation === 'create-folder' && (
                          <div className="text-sm text-gray-700 space-y-1">
                            <div className="text-xs uppercase tracking-wide text-gray-400 font-semibold">
                              Folder Path
                            </div>
                            <div className="font-mono bg-gray-100 px-3 py-2 rounded text-gray-900">
                              {selected.fileName}
                            </div>
                          </div>
                        )}

                        {selected.operation === 'rename-item' && (
                          <div className="text-sm text-gray-700 space-y-3">
                            <div>
                              <div className="text-xs uppercase tracking-wide text-gray-400 font-semibold mb-1">
                                Current Path ({selected.itemType || 'item'})
                              </div>
                              <div className="font-mono bg-gray-100 px-3 py-2 rounded text-gray-900">
                                {selected.oldPath}
                              </div>
                            </div>
                            <div>
                              <div className="text-xs uppercase tracking-wide text-gray-400 font-semibold mb-1">
                                New Path
                              </div>
                              <div className="font-mono bg-blue-50 border border-blue-200 px-3 py-2 rounded text-blue-900">
                                {selected.newPath}
                              </div>
                            </div>
                          </div>
                        )}

                        {selected.operation === 'delete-item' && (
                          <div className="text-sm text-gray-700 space-y-1">
                            <div className="text-xs uppercase tracking-wide text-gray-400 font-semibold">
                              Folder to Delete
                            </div>
                            <div className="font-mono bg-red-50 border border-red-200 px-3 py-2 rounded text-red-900">
                              {selected.fileName}
                            </div>
                          </div>
                        )}
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

export default ApprovalPanel;

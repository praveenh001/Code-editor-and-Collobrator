import { FileSystemItem, FileItem, FolderItem } from '../types';
import JSZip from 'jszip';

const RESERVED_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'tostring',
  'valueof',
  'hasownproperty',
]);

export const isSafePathSegment = (segment: string): boolean => {
  if (!segment || segment === '.' || segment === '..') return false;
  if (RESERVED_KEYS.has(segment.toLowerCase())) return false;
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f\\:<>"|?*]/u.test(segment)) return false;
  return true;
};

export const isSafeClientPath = (path: string): boolean => {
  if (!path || path.startsWith('/') || path.endsWith('/')) return false;
  return path.split('/').every(isSafePathSegment);
};

export const sanitizeDownloadName = (name: string): string => {
  const base = name.split('/').pop() || 'download';
  const cleaned = base.replace(/[^a-zA-Z0-9._-]/g, '_');
  return cleaned && cleaned !== '.' && cleaned !== '..' ? cleaned : 'download';
};

export const createFile = (name: string, content: string = ''): FileItem => ({
  name,
  content,
  type: 'file',
  createdAt: new Date()
});

export const createFolder = (name: string): FolderItem => ({
  name,
  type: 'folder',
  children: {},
  expanded: true,
  createdAt: new Date()
});

export const getFileExtension = (fileName: string): string => {
  return fileName.split('.').pop()?.toLowerCase() || '';
};

export const getLanguageFromExtension = (extension: string): string => {
  const langMap: { [key: string]: string } = {
    'js': 'javascript',
    'jsx': 'javascript',
    'ts': 'typescript',
    'tsx': 'typescript',
    'py': 'python',
    'java': 'java',
    'cpp': 'cpp',
    'cc': 'cpp',
    'cxx': 'cpp',
    'c': 'c',
    'go': 'go',
    'rs': 'rust',
    'php': 'php',
    'rb': 'ruby',
    'sh': 'shell',
    'bash': 'shell',
    'html': 'html',
    'htm': 'html',
    'css': 'css',
    'json': 'json',
    'md': 'markdown',
    'yml': 'yaml',
    'yaml': 'yaml',
    'xml': 'xml'
  };
  
  return langMap[extension] || 'plaintext';
};

export const getLanguageFromFileName = (fileName: string): string => {
  return getLanguageFromExtension(getFileExtension(fileName));
};

export const flattenFileSystem = (items: { [key: string]: FileSystemItem }, prefix: string = ''): { [key: string]: FileItem } => {
  const result: { [key: string]: FileItem } = {};
  
  Object.entries(items).forEach(([key, item]) => {
    if (!isSafePathSegment(key)) return;
    const fullPath = prefix ? `${prefix}/${key}` : key;
    
    if (item.type === 'file') {
      result[fullPath] = item;
    } else if (item.type === 'folder') {
      Object.assign(result, flattenFileSystem(item.children, fullPath));
    }
  });
  
  return result;
};

export const findItemByPath = (items: { [key: string]: FileSystemItem }, path: string): FileSystemItem | null => {
  if (!isSafeClientPath(path)) return null;
  const parts = path.split('/').filter(Boolean);
  let currentMap: { [key: string]: FileSystemItem } = items;
  let found: FileSystemItem | null = null;

  for (let i = 0; i < parts.length; i++) {
    const item: FileSystemItem | undefined = Object.prototype.hasOwnProperty.call(currentMap, parts[i])
      ? currentMap[parts[i]]
      : undefined;
    if (!item) return null;
    if (i === parts.length - 1) {
      found = item;
    } else if (item.type === 'folder') {
      currentMap = item.children;
    } else {
      return null;
    }
  }

  return found;
};

export const downloadFile = (fileName: string, content: string) => {
  const blob = new Blob([content], { type: 'text/plain' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = sanitizeDownloadName(fileName);
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
};

export const downloadFolder = (folderName: string, items: { [key: string]: FileSystemItem }) => {
  const zip = new JSZip();
  
  const addToZip = (entries: { [key: string]: FileSystemItem }, folder: JSZip) => {
    Object.entries(entries).forEach(([name, item]) => {
      if (!isSafePathSegment(name)) return;
      if (item.type === 'file') {
        folder.file(name, item.content);
      } else if (item.type === 'folder') {
        const subFolder = folder.folder(name);
        if (subFolder) {
          addToZip(item.children, subFolder);
        }
      }
    });
  };
  
  addToZip(items, zip);
  
  zip.generateAsync({ type: 'blob' }).then((content: Blob) => {
    const url = URL.createObjectURL(content);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${sanitizeDownloadName(folderName)}.zip`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  });
};

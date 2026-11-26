import { FileSystemItem, FileItem, FolderItem } from '../types';
import JSZip from 'jszip';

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
  const parts = path.split('/').filter(Boolean);
  let currentMap: { [key: string]: FileSystemItem } = items;
  let found: FileSystemItem | null = null;

  for (let i = 0; i < parts.length; i++) {
    const item: FileSystemItem | undefined = currentMap[parts[i]];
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
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
};

export const downloadFolder = (folderName: string, items: { [key: string]: FileSystemItem }) => {
  const zip = new JSZip();
  
  const addToZip = (entries: { [key: string]: FileSystemItem }, folder: JSZip) => {
    Object.entries(entries).forEach(([name, item]) => {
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
    a.download = `${folderName}.zip`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  });
};
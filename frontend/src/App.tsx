// App.tsx
import { useState, useEffect, useCallback, useRef } from "react";
import {
  BrowserRouter as Router,
  Routes,
  Route,
  useNavigate,
} from "react-router-dom";
import CodeEditor, { CursorPosition } from "./components/CodeEditor";
import FileExplorer from "./components/FileExplorer";
import Terminal from "./components/Terminal";
import UserList from "./components/UserList";
import RoomManager from "./components/RoomManager";
import LandingPage from "./components/LandingPage";
import useSocket from "./hooks/useSocket";
import { api } from "./utils/api";
import { FileSystemItem, FileItem, FolderItem, User, Proposal, PendingJoin } from "./types";
import {
  createFolder,
  flattenFileSystem,
  getLanguageFromFileName,
  isSafeClientPath,
  isSafePathSegment,
} from "./utils/fileSystem";
import RoomChat, { ChatMessage } from "./components/RoomChat";
import ApprovalPanel from "./components/ApprovalPanel";
import { Lock, GitPullRequest, Send, Undo2, UserPlus, Check, X, Loader, Trash2 } from "lucide-react";

const ALLOWED_THEMES = new Set(["vs-dark", "light", "hc-black"]);

// Host/member tokens prove identity on reconnect (stored per room in sessionStorage).
const hostTokenKey = (roomId: string) => `codesync-host-token-${roomId}`;
const getHostToken = (roomId: string) =>
  sessionStorage.getItem(hostTokenKey(roomId)) || undefined;
const memberTokenKey = (roomId: string) => `codesync-member-token-${roomId}`;
const getMemberToken = (roomId: string) =>
  sessionStorage.getItem(memberTokenKey(roomId)) || undefined;

const cloneFS = (
  items: { [key: string]: FileSystemItem }
): { [key: string]: FileSystemItem } => {
  const copy: { [key: string]: FileSystemItem } = {};
  for (const [k, item] of Object.entries(items)) {
    if (item.type === "folder") {
      copy[k] = { ...item, children: cloneFS(item.children) };
    } else {
      copy[k] = { ...item };
    }
  }
  return copy;
};

const remapPathKey = (
  record: { [file: string]: string },
  oldPath: string,
  newPath: string
): { [file: string]: string } => {
  const next: { [file: string]: string } = {};
  for (const [k, v] of Object.entries(record)) {
    if (k === oldPath) {
      next[newPath] = v;
    } else if (k.startsWith(oldPath + "/")) {
      next[newPath + k.slice(oldPath.length)] = v;
    } else {
      next[k] = v;
    }
  }
  return next;
};

const omitDeletedPaths = (
  record: { [file: string]: string },
  deletedPath: string
): { [file: string]: string } => {
  const next: { [file: string]: string } = {};
  for (const [k, v] of Object.entries(record)) {
    if (k !== deletedPath && !k.startsWith(deletedPath + "/")) {
      next[k] = v;
    }
  }
  return next;
};

const MainAppContent = () => {
  const navigate = useNavigate();

  // --- State ---
  const [roomId, setRoomId] = useState<string | null>(null);
  const [isInRoom, setIsInRoom] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [roomError, setRoomError] = useState<string | null>(null);
  const [isLeaving, setIsLeaving] = useState(false);
  const [isReloading, setIsReloading] = useState(false);

  // Host persistent state
  const [hostId, setHostId] = useState<string>("");

  // File system
  const [fileSystem, setFileSystem] = useState<{ [key: string]: FileSystemItem }>({});
  const [currentFile, setCurrentFile] = useState<string | null>(null);

  // Users
  const [users, setUsers] = useState<User[]>([]);
  const [currentUserId, setCurrentUserId] = useState<string>("");

  // Terminal
  const [terminalOutput, setTerminalOutput] = useState<string[]>([]);
  const [isExecuting, setIsExecuting] = useState(false);

  // Remote Cursors
  const [remoteCursors, setRemoteCursors] = useState<{
    [userId: string]: { userName: string; position: CursorPosition; fileName: string };
  }>({});

  // Theme selector
  const [theme, setTheme] = useState<string>("vs-dark");

  // Chat messages
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([]);

  // Host-approval workflow
  const [requireApproval, setRequireApproval] = useState(false);
  const [drafts, setDrafts] = useState<{ [file: string]: string }>({});      // my unapproved edits
  const [submitted, setSubmitted] = useState<{ [file: string]: string }>({}); // what I sent for review
  const [proposals, setProposals] = useState<Proposal[]>([]);                // host's review queue
  const [pendingOpIds, setPendingOpIds] = useState<string[]>([]);            // participant's pending file-op requests
  const [pendingJoin, setPendingJoin] = useState<{ roomId: string; userName: string } | null>(null);
  const [pendingJoins, setPendingJoins] = useState<PendingJoin[]>([]);       // host's join requests queue
  const [showJoinRequests, setShowJoinRequests] = useState(false);
  const [showReview, setShowReview] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const currentFileRef = useRef<string | null>(currentFile);
  currentFileRef.current = currentFile;
  const isInRoomRef = useRef(isInRoom);
  isInRoomRef.current = isInRoom;
  const roomIdRef = useRef<string | null>(roomId);
  roomIdRef.current = roomId;
  const proposalsRef = useRef<Proposal[]>(proposals);
  proposalsRef.current = proposals;
  const pendingJoinsRef = useRef<PendingJoin[]>(pendingJoins);
  pendingJoinsRef.current = pendingJoins;
  const pendingJoinRef = useRef<{ roomId: string; userName: string } | null>(pendingJoin);
  pendingJoinRef.current = pendingJoin;
  const draftsRef = useRef<{ [file: string]: string }>(drafts);
  draftsRef.current = drafts;

  const notify = useCallback((msg: string) => {
    setNotice(msg);
    setTimeout(() => setNotice((cur) => (cur === msg ? null : cur)), 6000);
  }, []);

  const { socket, isConnected, error } = useSocket();
  const files = flattenFileSystem(fileSystem);
  const isHost = currentUserId !== "" && currentUserId === hostId;

  // --- Detect tab reload ---
  useEffect(() => {
    const beforeUnload = () => {
      sessionStorage.setItem("codesync-reloading", "true");
      setIsReloading(true);
    };
    window.addEventListener("beforeunload", beforeUnload);
    return () => window.removeEventListener("beforeunload", beforeUnload);
  }, []);

  // --- Auto rejoin logic ---
  useEffect(() => {
    const savedRoomId = sessionStorage.getItem("codesync-room");
    const savedUser = sessionStorage.getItem("codesync-user");
    const sessionFlag = sessionStorage.getItem("codesync-session-active");
    const reloadFlag = sessionStorage.getItem("codesync-reloading");

    const isSameTabRefresh = performance
      .getEntriesByType("navigation")
      .some((nav) => (nav as PerformanceNavigationTiming).type === "reload");

    if (savedRoomId && savedUser && socket) {
      if (isSameTabRefresh || sessionFlag === "true" || reloadFlag === "true") {
        socket.emit("join-room", {
          roomId: savedRoomId,
          userName: savedUser,
          hostToken: getHostToken(savedRoomId),
          memberToken: getMemberToken(savedRoomId),
        });
        setRoomId(savedRoomId);
        setTerminalOutput([`🔄 Reconnected to room ${savedRoomId}`]);
        sessionStorage.removeItem("codesync-reloading");
        setIsReloading(false);
      } else {
        sessionStorage.removeItem("codesync-room");
        sessionStorage.removeItem("codesync-user");
        sessionStorage.removeItem("codesync-session-active");
      }
    }
  }, [socket]);

  // --- Socket event handlers ---
  useEffect(() => {
    if (!socket) return;

    if (socket.connected && socket.id) {
      setCurrentUserId(socket.id);
    }

    socket.on("connect", () => setCurrentUserId(socket.id ?? ""));

    socket.on(
      "join-pending",
      ({ roomId: rId, userName: uName }: { roomId: string; userName: string }) => {
        setIsLoading(false);
        setIsInRoom(false);
        setPendingJoin({ roomId: rId, userName: uName });
      }
    );

    socket.on(
      "join-approved",
      ({
        roomId: rId,
        userName: uName,
        memberToken,
      }: {
        roomId: string;
        userName: string;
        memberToken?: string;
      }) => {
        setIsLoading(false);
        setPendingJoin(null);
        setRoomId(rId);
        setIsInRoom(true);
        sessionStorage.setItem("codesync-room", rId);
        sessionStorage.setItem("codesync-user", uName);
        sessionStorage.setItem("codesync-session-active", "true");
        if (memberToken) {
          sessionStorage.setItem(memberTokenKey(rId), memberToken);
        }
        setTerminalOutput((prev) =>
          prev.length > 0
            ? prev
            : [`🚀 Welcome to room ${rId}!`, `📝 You can start coding now...`]
        );
      }
    );

    socket.on(
      "join-rejected",
      ({ roomId: rId, message }: { roomId?: string; message?: string }) => {
        setIsLoading(false);
        setPendingJoin(null);
        setIsInRoom(false);
        setRoomId(null);
        sessionStorage.removeItem("codesync-room");
        sessionStorage.removeItem("codesync-user");
        sessionStorage.removeItem("codesync-session-active");
        if (rId) {
          sessionStorage.removeItem(hostTokenKey(rId));
          sessionStorage.removeItem(memberTokenKey(rId));
        }
        setRoomError(message || "Your request to join the room was declined by the host.");
      }
    );

    socket.on("pending-joins-sync", (list: PendingJoin[]) => {
      const prev = pendingJoinsRef.current;
      if (list.length > prev.length) {
        const known = new Set(prev.map((j) => j.id));
        const fresh = list.find((j) => !known.has(j.id));
        if (fresh) {
          notify(`${fresh.name} wants to join the room`);
        }
      }
      if (list.length === 0) setShowJoinRequests(false);
      setPendingJoins(list);
    });

    socket.on("files-sync", (syncedFiles: { [key: string]: FileSystemItem }) => {
      if (!syncedFiles || typeof syncedFiles !== "object") return;
      const hierarchical: { [key: string]: FileSystemItem } = {};
      const entries = Object.entries(syncedFiles)
        .filter(([path]) => isSafeClientPath(path))
        .sort(([, a], [, b]) => {
          if (a.type === b.type) return 0;
          return a.type === "folder" ? -1 : 1;
        });

      entries.forEach(([path, item]) => {
        const parts = path.split("/");
        let current: { [key: string]: FileSystemItem } = hierarchical;

        for (let i = 0; i < parts.length - 1; i++) {
          const part = parts[i];
          if (!isSafePathSegment(part)) return;
          const existing = Object.prototype.hasOwnProperty.call(current, part)
            ? current[part]
            : undefined;
          if (!existing || existing.type !== "folder") {
            current[part] = createFolder(part);
          }
          current = (current[part] as FolderItem).children;
        }

        const baseName = parts[parts.length - 1];
        if (!isSafePathSegment(baseName)) return;
        if (item.type === "folder") {
          const existing = Object.prototype.hasOwnProperty.call(current, baseName)
            ? current[baseName]
            : undefined;
          current[baseName] =
            existing && existing.type === "folder"
              ? { ...item, name: baseName, children: existing.children }
              : { ...item, name: baseName, children: item.children || {} };
        } else {
          current[baseName] = { ...item, name: baseName };
        }
      });

      setFileSystem(hierarchical);

      const flatFiles = flattenFileSystem(hierarchical);
      const firstFile = Object.keys(flatFiles)[0] ?? null;
      if (firstFile && (!currentFileRef.current || !flatFiles[currentFileRef.current])) {
        setCurrentFile(firstFile);
      }
    });

    // Receive updated user list + hostId
    socket.on("users-list", ({ users: list, hostId: nextHostId }) => {
      setUsers(list);
      setHostId(nextHostId ?? "");
    });

    socket.on("user-joined", ({ user, users: updatedUsers, hostId: nextHostId }) => {
      setUsers(updatedUsers);
      setHostId(nextHostId ?? "");
      setTerminalOutput((p) => [...p, `👋 ${user.name} joined the room`]);
    });

    socket.on("user-left", ({ userId, users: updatedUsers, hostId: nextHostId }) => {
      setUsers(updatedUsers);
      setHostId(nextHostId ?? "");
      setRemoteCursors((prev) => {
        const copy = { ...prev };
        delete copy[userId];
        return copy;
      });
    });

    socket.on("code-update", ({ fileName, content }) =>
      updateFileInHierarchy(fileName, content)
    );

    socket.on("file-created", ({ fileName, file }) =>
      addFileToHierarchy(fileName, file)
    );

    socket.on("folder-created", ({ folderName, folder }) =>
      addFolderToHierarchy(folderName, folder)
    );

    socket.on("item-deleted", ({ path }: { path: string }) => {
      removeItemFromHierarchy(path);
      setCurrentFile((cur) =>
        cur && (cur === path || cur.startsWith(path + "/")) ? null : cur
      );
      setDrafts((prev) => omitDeletedPaths(prev, path));
      setSubmitted((prev) => omitDeletedPaths(prev, path));
      setRemoteCursors((prev) => {
        const next: typeof prev = {};
        for (const [uid, cursor] of Object.entries(prev)) {
          if (cursor.fileName !== path && !cursor.fileName.startsWith(path + "/")) {
            next[uid] = cursor;
          }
        }
        return next;
      });
    });

    socket.on("item-renamed", ({ oldPath, newPath }: { oldPath: string; newPath: string }) => {
      renameItemInHierarchy(oldPath, newPath);
      setCurrentFile((cur) => {
        if (!cur) return cur;
        if (cur === oldPath) return newPath;
        if (cur.startsWith(oldPath + "/")) return newPath + cur.slice(oldPath.length);
        return cur;
      });
      setDrafts((prev) => remapPathKey(prev, oldPath, newPath));
      setSubmitted((prev) => remapPathKey(prev, oldPath, newPath));
      setRemoteCursors((prev) => {
        const next: typeof prev = {};
        for (const [uid, cursor] of Object.entries(prev)) {
          let fileName = cursor.fileName;
          if (fileName === oldPath) fileName = newPath;
          else if (fileName.startsWith(oldPath + "/")) {
            fileName = newPath + fileName.slice(oldPath.length);
          }
          next[uid] = { ...cursor, fileName };
        }
        return next;
      });
    });

    socket.on("code-executed", ({ output, executedBy }: { output: string; executedBy?: string }) => {
      setTerminalOutput((p) => [
        ...p,
        `> Code executed${executedBy ? ` by ${executedBy}` : ""}:`,
        output,
      ]);
      setIsExecuting(false);
    });

    socket.on("error", ({ message }: { message: string }) => {
      setIsLoading(false);
      setTerminalOutput((p) => [...p, `❌ Error: ${message}`]);
      notify(message);

      if ((isInRoomRef.current || pendingJoinRef.current) && message === "Room not found") {
        const activeRoom = roomIdRef.current;
        sessionStorage.removeItem("codesync-room");
        sessionStorage.removeItem("codesync-user");
        sessionStorage.removeItem("codesync-session-active");
        if (activeRoom) {
          sessionStorage.removeItem(hostTokenKey(activeRoom));
          sessionStorage.removeItem(memberTokenKey(activeRoom));
        }
        setPendingJoin(null);
        setIsInRoom(false);
        setRoomId(null);
        setHostId("");
        setUsers([]);
        setFileSystem({});
        setCurrentFile(null);
        setRoomError("Room not found or expired. Please create or join another room.");
      }
    });

    const resetRoomState = (errMsg?: string) => {
      const activeRoom = roomIdRef.current;
      sessionStorage.removeItem("codesync-room");
      sessionStorage.removeItem("codesync-user");
      sessionStorage.removeItem("codesync-session-active");
      if (activeRoom) {
        sessionStorage.removeItem(hostTokenKey(activeRoom));
        sessionStorage.removeItem(memberTokenKey(activeRoom));
      }
      setPendingJoin(null);
      setIsInRoom(false);
      setRoomId(null);
      setHostId("");
      setUsers([]);
      setFileSystem({});
      setCurrentFile(null);
      setRemoteCursors({});
      setChatMessages([]);
      setDrafts({});
      setSubmitted({});
      setProposals([]);
      setPendingOpIds([]);
      setPendingJoins([]);
      setShowJoinRequests(false);
      setShowReview(false);
      setRequireApproval(false);
      if (errMsg) setRoomError(errMsg);
    };

    socket.on("kicked", ({ message }: { message?: string }) => {
      resetRoomState(message || "You were kicked from the room by the host.");
      setTerminalOutput(["❌ You were kicked from the room by the host."]);
      navigate("/room");
    });

    socket.on("room-deleted", ({ message }: { message?: string }) => {
      resetRoomState(message || "This room was deleted by the host.");
      setTerminalOutput(["🗑 This room was deleted by the host."]);
      navigate("/room");
    });

    socket.on("cursor-update", ({ userId, userName, position, fileName }) => {
      setRemoteCursors((prev) => ({
        ...prev,
        [userId]: { userName, position, fileName },
      }));
    });

    socket.on("chat-message-receive", (msg: ChatMessage) => {
      setChatMessages((p) => [...p, msg]);
    });

    // --- Host approval events ---
    socket.on("host-token", ({ roomId: rId, hostToken }) => {
      if (rId && hostToken) sessionStorage.setItem(hostTokenKey(rId), hostToken);
    });

    socket.on("member-token", ({ roomId: rId, memberToken }) => {
      if (rId && memberToken) sessionStorage.setItem(memberTokenKey(rId), memberToken);
    });

    socket.on("approval-mode", ({ enabled }: { enabled: boolean }) => {
      setRequireApproval(enabled);
      if (!enabled) {
        // Mode off: unapproved drafts and pending requests are dropped
        if (Object.keys(draftsRef.current).length > 0) {
          notify("Approval mode was turned off. Your unsubmitted drafts were discarded.");
        }
        setDrafts({});
        setSubmitted({});
        setPendingOpIds([]);
      } else {
        notify("Host approval is now required for changes.");
      }
    });

    socket.on(
      "proposal-submitted",
      ({
        proposalId,
        kind,
        operation,
        fileName,
        oldPath,
        newPath,
      }: {
        proposalId: string;
        kind?: "edit" | "file-op";
        operation?: Proposal["operation"];
        fileName: string;
        oldPath?: string;
        newPath?: string;
      }) => {
        if (kind === "file-op") {
          setPendingOpIds((prev) => (prev.includes(proposalId) ? prev : [...prev, proposalId]));
          if (operation === "create-file") {
            notify(`Requested host approval to create file ${fileName}.`);
          } else if (operation === "create-folder") {
            notify(`Requested host approval to create folder ${fileName}.`);
          } else if (operation === "rename-item") {
            notify(`Requested host approval to rename ${oldPath} → ${newPath}.`);
          } else if (operation === "delete-item") {
            notify(`Requested host approval to delete ${fileName}.`);
          }
        }
      }
    );

    socket.on("proposals-sync", (list: Proposal[]) => {
      const prev = proposalsRef.current;
      if (list.length > prev.length) {
        const known = new Set(prev.map((p) => p.id));
        const fresh = list.find((p) => !known.has(p.id));
        if (fresh) {
          if (fresh.kind === "file-op") {
            if (fresh.operation === "create-file") {
              notify(`${fresh.fromName} requested to create file ${fresh.fileName}`);
            } else if (fresh.operation === "create-folder") {
              notify(`${fresh.fromName} requested to create folder ${fresh.fileName}`);
            } else if (fresh.operation === "rename-item") {
              notify(`${fresh.fromName} requested to rename ${fresh.oldPath} → ${fresh.newPath}`);
            } else if (fresh.operation === "delete-item") {
              notify(`${fresh.fromName} requested to delete ${fresh.fileName}`);
            }
          } else {
            notify(`${fresh.fromName} submitted changes to ${fresh.fileName}`);
          }
        }
      }
      setProposals(list);
    });

    socket.on(
      "proposal-result",
      ({
        proposalId,
        kind,
        operation,
        fileName,
        oldPath,
        newPath,
        content,
        approved,
        reason,
        reviewedBy,
      }: {
        proposalId?: string;
        kind?: "edit" | "file-op";
        operation?: Proposal["operation"];
        fileName: string;
        oldPath?: string;
        newPath?: string;
        content?: string;
        approved: boolean;
        reason?: string;
        reviewedBy?: string;
      }) => {
        if (kind === "file-op") {
          if (proposalId) {
            setPendingOpIds((prev) => prev.filter((id) => id !== proposalId));
          }
          const actionLabel =
            operation === "create-file"
              ? `create file ${fileName}`
              : operation === "create-folder"
              ? `create folder ${fileName}`
              : operation === "rename-item"
              ? `rename ${oldPath} → ${newPath}`
              : operation === "delete-item"
              ? `delete ${fileName}`
              : fileName;

          if (approved) {
            notify(`✅ Request to ${actionLabel} was approved by ${reviewedBy ?? "the host"}.`);
          } else {
            notify(
              reason
                ? `Your request to ${actionLabel} could not be applied: ${reason}.`
                : `❌ Your request to ${actionLabel} was rejected by ${reviewedBy ?? "the host"}.`
            );
          }
          return;
        }

        setSubmitted((prev) => {
          if (prev[fileName] !== content) return prev;
          const copy = { ...prev };
          delete copy[fileName];
          return copy;
        });
        if (approved) {
          // Drop the draft only if it's exactly what was approved (keep newer edits)
          setDrafts((prev) => {
            if (prev[fileName] !== content) return prev;
            const copy = { ...prev };
            delete copy[fileName];
            return copy;
          });
          notify(`✅ Your changes to ${fileName} were approved by ${reviewedBy ?? "the host"}.`);
        } else {
          notify(
            reason
              ? `Your changes to ${fileName} could not be applied: ${reason}.`
              : `❌ Your changes to ${fileName} were rejected. Your draft is still here; edit and resubmit.`
          );
        }
      }
    );

    return () => {
      socket.removeAllListeners();
    };
  }, [socket, navigate, notify]);

  // File system helpers
  const updateFileInHierarchy = (path: string, content: string) => {
    setFileSystem((prev) => {
      const newFS = cloneFS(prev);
      const parts = path.split("/");
      let current: { [key: string]: FileSystemItem } = newFS;

      for (let i = 0; i < parts.length - 1; i++) {
        const folder = current[parts[i]];
        if (!folder || folder.type !== "folder") return prev;
        current = folder.children;
      }

      const name = parts[parts.length - 1];
      const target = current[name];
      if (target?.type === "file") {
        current[name] = { ...target, content };
      }

      return newFS;
    });
  };

  const addFileToHierarchy = (path: string, file: FileItem) => {
    setFileSystem((prev) => {
      const newFS = cloneFS(prev);
      const parts = path.split("/");
      let current: { [key: string]: FileSystemItem } = newFS;

      for (let i = 0; i < parts.length - 1; i++) {
        const part = parts[i];
        const existing = current[part];
        if (!existing || existing.type !== "folder") {
          current[part] = createFolder(part);
        }
        current = (current[part] as FolderItem).children;
      }

      const baseName = parts[parts.length - 1];
      current[baseName] = { ...file, name: baseName };
      return newFS;
    });
  };

  const addFolderToHierarchy = (path: string, folder: FolderItem) => {
    setFileSystem((prev) => {
      const newFS = cloneFS(prev);
      const parts = path.split("/");
      let current: { [key: string]: FileSystemItem } = newFS;

      for (let i = 0; i < parts.length - 1; i++) {
        const part = parts[i];
        const existing = current[part];
        if (!existing || existing.type !== "folder") {
          current[part] = createFolder(part);
        }
        current = (current[part] as FolderItem).children;
      }

      const baseName = parts[parts.length - 1];
      current[baseName] = { ...folder, name: baseName, children: folder.children || {} };
      return newFS;
    });
  };

  const removeItemFromHierarchy = (path: string) => {
    setFileSystem((prev) => {
      const newFS = cloneFS(prev);
      const parts = path.split("/");
      let current: { [key: string]: FileSystemItem } = newFS;

      for (let i = 0; i < parts.length - 1; i++) {
        const folder = current[parts[i]];
        if (!folder || folder.type !== "folder") return newFS;
        current = folder.children;
      }

      delete current[parts[parts.length - 1]];
      return newFS;
    });
  };

  const renameItemInHierarchy = (oldPath: string, newPath: string) => {
    setFileSystem((prev) => {
      const newFS = cloneFS(prev);

      const oldParts = oldPath.split("/");
      let oldCurrent: { [key: string]: FileSystemItem } = newFS;

      for (let i = 0; i < oldParts.length - 1; i++) {
        const folder = oldCurrent[oldParts[i]];
        if (!folder || folder.type !== "folder") return prev;
        oldCurrent = folder.children;
      }

      const item = oldCurrent[oldParts[oldParts.length - 1]];
      if (!item) return prev;

      const newParts = newPath.split("/");
      let newCurrent: { [key: string]: FileSystemItem } = newFS;

      for (let i = 0; i < newParts.length - 1; i++) {
        const part = newParts[i];
        const existing = newCurrent[part];
        if (!existing || existing.type !== "folder") {
          newCurrent[part] = createFolder(part);
        }
        newCurrent = (newCurrent[part] as FolderItem).children;
      }

      newCurrent[newParts[newParts.length - 1]] = {
        ...item,
        name: newParts[newParts.length - 1],
      };

      delete oldCurrent[oldParts[oldParts.length - 1]];
      return newFS;
    });
  };

  const toggleFolderInHierarchy = (path: string) => {
    setFileSystem((prev) => {
      const newFS = cloneFS(prev);
      const parts = path.split("/");
      let current: { [key: string]: FileSystemItem } = newFS;

      for (let i = 0; i < parts.length - 1; i++) {
        const folder = current[parts[i]];
        if (!folder || folder.type !== "folder") return prev;
        current = folder.children;
      }

      const name = parts[parts.length - 1];
      const target = current[name];
      if (target && target.type === "folder") {
        target.expanded = !target.expanded;
      }

      return newFS;
    });
  };

  // --- Room actions ---
  const createRoom = useCallback(async (passcode?: string): Promise<string | null> => {
    setIsLoading(true);
    setRoomError(null);
    try {
      const data = await api.createRoom(passcode);
      if (data.roomId && data.hostToken) {
        sessionStorage.setItem(hostTokenKey(data.roomId), data.hostToken);
      }
      return data.roomId || null;
    } catch (err) {
      const message = err instanceof Error ? err.message : "Failed to create room";
      setRoomError(message);
      return null;
    } finally {
      setIsLoading(false);
    }
  }, []);

  const joinRoom = useCallback(
    async (rId: string, uName: string, passcode?: string) => {
      if (!socket) {
        setRoomError("Not connected to server yet. Please try again.");
        return;
      }

      setIsLoading(true);
      setRoomError(null);
      try {
        const check = await api.checkRoom(rId);
        if (!check.exists) {
          setRoomError(`Room "${rId}" not found. Check the Room ID and try again.`);
          setIsLoading(false);
          return;
        }

        setTerminalOutput([]);
        socket.emit("join-room", {
          roomId: rId,
          userName: uName,
          ...(passcode ? { passcode } : {}),
          hostToken: getHostToken(rId),
          memberToken: getMemberToken(rId),
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : "Failed to join room";
        setRoomError(message);
        setIsLoading(false);
      }
    },
    [socket]
  );

  const cancelWaiting = useCallback(() => {
    if (socket && pendingJoin) {
      socket.emit("leave-waiting", { roomId: pendingJoin.roomId });
    }
    setPendingJoin(null);
    setIsLoading(false);
  }, [socket, pendingJoin]);

  const handleReviewJoin = useCallback(
    (userId: string, approved: boolean) => {
      if (socket && roomId) {
        socket.emit("review-join", { roomId, userId, approved });
      }
    },
    [socket, roomId]
  );

  const leaveRoom = useCallback(() => {
    if (socket && roomId && !isReloading)
      socket.emit("leave-room", { roomId });

    sessionStorage.removeItem("codesync-room");
    sessionStorage.removeItem("codesync-user");
    sessionStorage.removeItem("codesync-session-active");
    if (roomId) {
      sessionStorage.removeItem(hostTokenKey(roomId));
      sessionStorage.removeItem(memberTokenKey(roomId));
    }

    setIsLeaving(true);

    setTimeout(() => {
      setPendingJoin(null);
      setIsInRoom(false);
      setRoomId(null);
      setHostId("");
      setUsers([]);
      setFileSystem({});
      setCurrentFile(null);
      setTerminalOutput(["👋 You left the room."]);
      setRemoteCursors({});
      setChatMessages([]);
      setDrafts({});
      setSubmitted({});
      setProposals([]);
      setPendingOpIds([]);
      setPendingJoins([]);
      setShowJoinRequests(false);
      setShowReview(false);
      setNotice(null);
      setRequireApproval(false);
      navigate("/");
      setIsLeaving(false);
    }, 800);
  }, [socket, roomId, navigate, isReloading]);

  const handleKickUser = useCallback((userId: string) => {
    if (socket && roomId) {
      socket.emit("kick-user", { targetUserId: userId, roomId });
    }
  }, [socket, roomId]);

  const handleSendMessage = useCallback(
    (msgText: string) => {
      if (socket && roomId) {
        socket.emit("send-chat-message", { message: msgText, roomId });
      }
    },
    [socket, roomId]
  );

  // --- Code handling ---
  const handleCodeChange = useCallback(
    (content: string) => {
      if (!currentFile || !socket || !roomId) return;

      // Approval mode: participants only edit a local draft. Nothing is shared
      // until the host approves a submitted proposal.
      if (requireApproval && !isHost) {
        setDrafts((prev) => ({ ...prev, [currentFile]: content }));
        return;
      }

      updateFileInHierarchy(currentFile, content);

      socket.emit("code-change", { fileName: currentFile, content, roomId });
    },
    [currentFile, socket, roomId, requireApproval, isHost]
  );

  const handleSubmitProposal = useCallback(() => {
    if (!socket || !roomId || !currentFile) return;
    const draft = drafts[currentFile];
    if (draft === undefined) return;
    socket.emit("submit-proposal", { roomId, fileName: currentFile, content: draft });
    setSubmitted((prev) => ({ ...prev, [currentFile]: draft }));
    notify(`Submitted ${currentFile} for host approval.`);
  }, [socket, roomId, currentFile, drafts, notify]);

  const handleDiscardDraft = useCallback(() => {
    if (!currentFile) return;
    setDrafts((prev) => {
      const copy = { ...prev };
      delete copy[currentFile];
      return copy;
    });
    setSubmitted((prev) => {
      const copy = { ...prev };
      delete copy[currentFile];
      return copy;
    });
  }, [currentFile]);

  const handleToggleApproval = useCallback(() => {
    if (socket && roomId) {
      socket.emit("set-approval-mode", { roomId, enabled: !requireApproval });
    }
  }, [socket, roomId, requireApproval]);

  const handleReview = useCallback(
    (proposalId: string, approved: boolean) => {
      if (socket && roomId) socket.emit("review-proposal", { roomId, proposalId, approved });
    },
    [socket, roomId]
  );

  const handleCursorChange = useCallback(
    (pos: CursorPosition) => {
      if (socket && roomId && currentFile)
        socket.emit("cursor-change", { position: pos, roomId, fileName: currentFile });
    },
    [socket, roomId, currentFile]
  );

  const handleCodeExecute = useCallback(
    async (code: string, language: string) => {
      if (!roomId) return;

      setIsExecuting(true);
      setTerminalOutput((p) => [...p, `> Executing ${language} code...`]);

      try {
        const result = await api.executeCode(code, language, roomId);
        setTerminalOutput((p) => [...p, result.output]);
      } catch (e) {
        setTerminalOutput((p) => [...p, `❌ Execution failed: ${e instanceof Error ? e.message : String(e)}`]);
      } finally {
        setIsExecuting(false);
      }
    },
    [roomId]
  );

  const handleDeleteRoom = useCallback(async () => {
    if (!roomId || !isHost) return;
    if (!confirm("Delete this room permanently for all participants?")) return;
    try {
      await api.deleteRoom(roomId);
    } catch (e) {
      notify(e instanceof Error ? e.message : "Failed to delete room");
    }
  }, [roomId, isHost, notify]);

  // --- If socket error ---
  if (error) {
    return (
      <div className="min-h-screen bg-red-50 flex items-center justify-center p-4">
        <div className="text-center">
          <h2 className="text-xl font-semibold text-red-600 mb-2">
            Connection Error
          </h2>
          <p>{error}</p>
          <p className="text-gray-600 mt-2">
            Ensure backend server runs on port 3001
          </p>
          <button
            onClick={() => window.location.reload()}
            className="mt-4 px-4 py-2 bg-red-600 text-white rounded hover:bg-red-700"
          >
            Retry
          </button>
        </div>
      </div>
    );
  }

  if (pendingJoin && !isInRoom) {
    return (
      <div className="min-h-screen bg-gradient-to-br from-gray-900 via-slate-900 to-zinc-900 text-white flex items-center justify-center p-4">
        <div className="max-w-md w-full bg-gray-800/90 border border-gray-700 rounded-2xl p-8 text-center shadow-2xl space-y-5">
          <div className="w-16 h-16 mx-auto rounded-2xl bg-amber-500/20 border border-amber-500/40 flex items-center justify-center">
            <Loader className="w-8 h-8 text-amber-400 animate-spin" />
          </div>
          <div className="space-y-2">
            <h2 className="text-2xl font-bold">Waiting for Host Approval</h2>
            <p className="text-sm text-gray-300">
              Your request as <span className="font-semibold text-white">{pendingJoin.userName}</span> to join room{" "}
              <span className="font-mono bg-gray-700 px-2 py-0.5 rounded text-cyan-300">
                {pendingJoin.roomId}
              </span>{" "}
              is pending approval from the host.
            </p>
          </div>
          <button
            onClick={cancelWaiting}
            className="w-full py-2.5 px-4 bg-gray-700 hover:bg-gray-600 text-white text-sm font-medium rounded-xl transition-colors"
          >
            Cancel Request
          </button>
        </div>
      </div>
    );
  }

  if (!isInRoom) {
    return (
      <RoomManager
        onCreateRoom={createRoom}
        onJoinRoom={joinRoom}
        isLoading={isLoading}
        errorMessage={roomError}
        onClearError={() => setRoomError(null)}
      />
    );
  }

  return (
    <div
      className={`h-screen flex flex-col bg-gray-100 relative ${isLeaving ? "opacity-0 transition-opacity duration-700" : "opacity-100"
        }`}
    >
      <header className="bg-white border-b border-gray-200 px-4 py-2 flex justify-between items-center">
        <div className="flex items-center gap-4">
          <h1 className="text-lg font-semibold text-gray-800">CodeSync</h1>
          <span className="text-sm text-gray-500">
            Room:{" "}
            <span className="font-mono bg-gray-100 px-2 py-1 rounded">
              {roomId}
            </span>
          </span>
        </div>

        <div className="flex items-center gap-3">
          {isHost && (
            <>
              <span className="text-yellow-600 font-semibold">⭐ Host</span>
              <label
                className="flex items-center gap-1 text-xs text-gray-700 cursor-pointer select-none"
                title="When on, other users' edits must be approved by you"
              >
                <input
                  type="checkbox"
                  checked={requireApproval}
                  onChange={handleToggleApproval}
                />
                Require approval
              </label>
              {(requireApproval || proposals.length > 0) && (
                <button
                  onClick={() => setShowReview(true)}
                  className="relative px-2 py-1 text-xs bg-blue-600 hover:bg-blue-700 text-white rounded flex items-center gap-1"
                >
                  <GitPullRequest className="w-3 h-3" />
                  Review
                  {proposals.length > 0 && (
                    <span className="ml-1 bg-red-500 text-white rounded-full px-1.5 text-[10px] font-bold">
                      {proposals.length}
                    </span>
                  )}
                </button>
              )}
              {pendingJoins.length > 0 && (
                <div className="relative">
                  <button
                    onClick={() => setShowJoinRequests((v) => !v)}
                    className="px-2 py-1 text-xs bg-amber-500 hover:bg-amber-600 text-white rounded flex items-center gap-1 font-medium"
                  >
                    <UserPlus className="w-3 h-3" />
                    Join Requests
                    <span className="ml-1 bg-red-600 text-white rounded-full px-1.5 text-[10px] font-bold">
                      {pendingJoins.length}
                    </span>
                  </button>
                  {showJoinRequests && (
                    <div className="absolute right-0 mt-2 w-72 bg-white border border-gray-200 rounded-lg shadow-xl z-50 p-3 space-y-2">
                      <div className="text-xs font-semibold text-gray-700">
                        Users waiting to join ({pendingJoins.length})
                      </div>
                      <div className="max-h-60 overflow-y-auto space-y-2">
                        {pendingJoins.map((req) => (
                          <div
                            key={req.id}
                            className="flex items-center justify-between gap-2 bg-gray-50 px-2.5 py-2 rounded border border-gray-200"
                          >
                            <span className="text-sm font-medium text-gray-800 truncate">
                              {req.name}
                            </span>
                            <div className="flex items-center gap-1 shrink-0">
                              <button
                                onClick={() => handleReviewJoin(req.id, true)}
                                className="p-1 bg-green-600 hover:bg-green-700 text-white rounded"
                                title={`Approve ${req.name}`}
                              >
                                <Check className="w-3.5 h-3.5" />
                              </button>
                              <button
                                onClick={() => handleReviewJoin(req.id, false)}
                                className="p-1 bg-red-500 hover:bg-red-600 text-white rounded"
                                title={`Decline ${req.name}`}
                              >
                                <X className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </>
          )}
          {!isHost && requireApproval && (
            <span
              className="flex items-center gap-1 text-xs text-orange-600 font-medium"
              title="Your edits and file operations require host approval"
            >
              <Lock className="w-3 h-3" /> Approval required
              {pendingOpIds.length > 0 && (
                <span className="ml-1 bg-orange-100 text-orange-700 px-1.5 py-0.5 rounded-full text-[10px] font-semibold">
                  {pendingOpIds.length} pending
                </span>
              )}
            </span>
          )}

          <select
            value={theme}
            onChange={(e) => {
              const next = e.target.value;
              if (ALLOWED_THEMES.has(next)) setTheme(next);
            }}
            className="px-2 py-1 text-xs bg-gray-100 border border-gray-300 rounded text-gray-700 focus:outline-none focus:ring-1 focus:ring-blue-500 cursor-pointer"
            title="Select editor theme"
          >
            <option value="vs-dark">VS Dark</option>
            <option value="light">Light</option>
            <option value="hc-black">High Contrast</option>
          </select>

          {isHost && (
            <button
              onClick={handleDeleteRoom}
              className="px-2.5 py-1 bg-gray-700 hover:bg-red-700 text-white text-sm rounded transition-colors flex items-center gap-1"
              title="Delete room permanently"
            >
              <Trash2 className="w-3.5 h-3.5" />
              Delete Room
            </button>
          )}

          <button
            onClick={leaveRoom}
            className="px-3 py-1 bg-red-500 hover:bg-red-600 text-white text-sm rounded transition-colors"
          >
            Leave Room
          </button>

          <div
            className={`w-2 h-2 rounded-full ${isConnected ? "bg-green-500" : "bg-red-500"
              }`}
          />
          <span className="text-sm text-gray-600">
            {isConnected ? "Connected" : "Disconnected"}
          </span>
        </div>
      </header>

      <div className="flex-1 flex overflow-hidden">
        <div className="w-64 border-r border-gray-300">
          <FileExplorer
            items={fileSystem}
            currentFile={currentFile}
            onFileSelect={(f) => setCurrentFile(f)}
            onFileCreate={(p, n) =>
              socket?.emit("create-file", {
                fileName: `${p ? p + "/" : ""}${n}`,
                roomId,
              })
            }
            onFolderCreate={(p, n) =>
              socket?.emit("create-folder", {
                folderName: `${p ? p + "/" : ""}${n}`,
                folder: createFolder(n),
                roomId,
              })
            }
            onItemDelete={(path) =>
              socket?.emit("delete-item", { path, roomId })
            }
            onItemRename={(oldP, newN) => {
              const parts = oldP.split("/");
              parts[parts.length - 1] = newN;
              socket?.emit("rename-item", {
                oldPath: oldP,
                newPath: parts.join("/"),
                roomId,
              });
            }}
            onFolderToggle={toggleFolderInHierarchy}
            onOpenFolder={() => { }}
            requiresApproval={!isHost && requireApproval}
          />
        </div>

        <div className="flex-1 flex flex-col">
          {currentFile && files[currentFile] ? (
            <>
              <div className="bg-gray-200 px-4 py-2 border-b border-gray-300 flex items-center gap-2">
                <span className="text-sm font-medium">{currentFile}</span>
                <div className="w-2 h-2 bg-blue-500 rounded-full" />

                {!isHost && requireApproval && drafts[currentFile] !== undefined && (
                  <div className="ml-auto flex items-center gap-2">
                    {submitted[currentFile] === drafts[currentFile] ? (
                      <span className="text-xs text-orange-700 bg-orange-100 px-2 py-1 rounded">
                        ⏳ Waiting for host review
                      </span>
                    ) : (
                      <span className="text-xs text-gray-600">Draft (not shared yet)</span>
                    )}
                    <button
                      onClick={handleSubmitProposal}
                      disabled={submitted[currentFile] === drafts[currentFile]}
                      className="px-2 py-1 text-xs bg-green-600 hover:bg-green-700 disabled:opacity-50 disabled:cursor-not-allowed text-white rounded flex items-center gap-1"
                    >
                      <Send className="w-3 h-3" /> Submit for approval
                    </button>
                    <button
                      onClick={handleDiscardDraft}
                      className="px-2 py-1 text-xs bg-gray-300 hover:bg-gray-400 text-gray-800 rounded flex items-center gap-1"
                    >
                      <Undo2 className="w-3 h-3" /> Discard
                    </button>
                  </div>
                )}
              </div>

              <div className="flex-1">
                <CodeEditor
                  fileName={currentFile}
                  content={
                    !isHost && requireApproval && drafts[currentFile] !== undefined
                      ? drafts[currentFile]
                      : files[currentFile]?.content || ""
                  }
                  language={getLanguageFromFileName(currentFile)}
                  onChange={handleCodeChange}
                  onCursorChange={handleCursorChange}
                  remoteCursors={remoteCursors}
                  theme={theme}
                />
              </div>
            </>
          ) : (
            <div className="flex-1 flex items-center justify-center text-gray-500">
              <div className="text-center">
                <p className="text-lg mb-2">No file selected</p>
                <p className="text-sm">Create or select a file from the explorer</p>
              </div>
            </div>
          )}
        </div>

        <div className="w-80 flex flex-col border-l border-gray-300">
          <div className="flex-1 border-b border-gray-300">
            <Terminal
              output={terminalOutput}
              isExecuting={isExecuting}
              onExecute={handleCodeExecute}
              currentFile={currentFile}
              files={files}
              onClear={() => setTerminalOutput([])}
            />
          </div>

          <div className="h-64 border-b border-gray-300">
            <RoomChat
              messages={chatMessages}
              onSendMessage={handleSendMessage}
              currentUserId={currentUserId}
            />
          </div>

          <div className="h-48">
            <UserList
              users={[...users].sort((a, b) =>
                a.id === hostId ? -1 : b.id === hostId ? 1 : 0
              )}
              currentUserId={currentUserId}
              hostId={hostId}
              onKickUser={handleKickUser}
              pendingJoins={pendingJoins}
              onReviewJoin={handleReviewJoin}
            />

          </div>
        </div>
      </div>

      {notice && (
        <div className="absolute top-14 left-1/2 -translate-x-1/2 z-40 bg-gray-900 text-white text-sm px-4 py-2 rounded shadow-lg max-w-lg">
          {notice}
        </div>
      )}

      {isHost && showReview && (
        <ApprovalPanel
          proposals={proposals}
          currentContent={Object.fromEntries(
            Object.entries(files).map(([path, f]) => [path, f.content])
          )}
          theme={theme}
          onApprove={(id) => handleReview(id, true)}
          onReject={(id) => handleReview(id, false)}
          onClose={() => setShowReview(false)}
        />
      )}

      {isLeaving && (
        <div className="absolute inset-0 flex items-center justify-center bg-gray-900 bg-opacity-80 text-white text-lg font-semibold animate-pulse">
          Leaving room...
        </div>
      )}
    </div>
  );
};

function App() {
  return (
    <Router>
      <Routes>
        <Route path="/" element={<LandingPage />} />
        <Route path="/room/*" element={<MainAppContent />} />
      </Routes>
    </Router>
  );
}

export default App;

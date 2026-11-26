import React from 'react';
import { Users, User, Crown, UserMinus, Check, X, Clock } from 'lucide-react';
import { PendingJoin } from '../types';

interface UserData {
  id: string;
  name: string;
  joinedAt?: Date;
}

interface UserListProps {
  users: UserData[];
  currentUserId: string;
  hostId: string;
  onKickUser?: (userId: string) => void;
  pendingJoins?: PendingJoin[];
  onReviewJoin?: (userId: string, approved: boolean) => void;
}

const UserList: React.FC<UserListProps> = ({
  users,
  currentUserId,
  hostId,
  onKickUser,
  pendingJoins = [],
  onReviewJoin,
}) => {
  const getRandomColor = (userId: string): string => {
    const colors = [
      'bg-blue-500',
      'bg-green-500',
      'bg-purple-500',
      'bg-pink-500',
      'bg-indigo-500',
      'bg-teal-500',
      'bg-orange-500',
      'bg-red-500'
    ];
    
    const index = userId.split('').reduce((acc, char) => acc + char.charCodeAt(0), 0);
    return colors[index % colors.length];
  };

  const getInitials = (name: string): string => {
    return name
      .split(' ')
      .map(word => word[0])
      .join('')
      .toUpperCase()
      .substring(0, 2);
  };

  const formatJoinTime = (joinedAt?: Date | string) => {
    if (!joinedAt) return 'Just now';
    const date = joinedAt instanceof Date ? joinedAt : new Date(joinedAt);
    return Number.isNaN(date.getTime()) ? 'Just now' : date.toLocaleString();
  };

  return (
    <div className="bg-gray-900 text-white p-4 border-l border-gray-700 h-full overflow-y-auto">
      <div className="flex items-center gap-2 mb-4 justify-between">
        <div className="flex items-center gap-2">
          <Users className="w-4 h-4 text-gray-400" />
          <h3 className="text-sm font-semibold text-gray-200">
            Participants ({users.length})
          </h3>
        </div>
        <div className="text-xs text-gray-400">
          {hostId ? 'Host highlighted' : ''}
        </div>
      </div>

      {hostId === currentUserId && pendingJoins.length > 0 && onReviewJoin && (
        <div className="mb-4 p-2.5 rounded-lg bg-amber-500/10 border border-amber-500/30 space-y-2">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-amber-300">
            <Clock className="w-3.5 h-3.5" />
            Join Requests ({pendingJoins.length})
          </div>
          {pendingJoins.map((req) => (
            <div
              key={req.id}
              className="flex items-center justify-between gap-2 bg-gray-800/80 px-2.5 py-1.5 rounded"
            >
              <span className="text-xs font-medium text-gray-100 truncate">
                {req.name}
              </span>
              <div className="flex items-center gap-1 shrink-0">
                <button
                  onClick={() => onReviewJoin(req.id, true)}
                  className="p-1 bg-green-600 hover:bg-green-700 text-white rounded"
                  title={`Approve ${req.name}`}
                >
                  <Check className="w-3.5 h-3.5" />
                </button>
                <button
                  onClick={() => onReviewJoin(req.id, false)}
                  className="p-1 bg-red-600 hover:bg-red-700 text-white rounded"
                  title={`Decline ${req.name}`}
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      <div className="space-y-2">
        {users.map((user) => (
          <div
            key={user.id}
            className={`flex items-center gap-3 p-2 rounded-lg transition-colors ${
              user.id === currentUserId 
                ? 'bg-blue-600 bg-opacity-20 border border-blue-600' 
                : 'hover:bg-gray-800'
            }`}
          >
            {/* Avatar */}
            <div className={`w-8 h-8 rounded-full flex items-center justify-center text-white text-xs font-semibold ${getRandomColor(user.id)}`}>
              {getInitials(user.name)}
            </div>

            {/* User Info */}
            <div className="flex-1 min-w-0">
              <div className="flex items-center gap-2">
                <span className="text-sm font-medium truncate">
                  {user.name}
                  {user.id === currentUserId && (
                    <span className="text-xs text-gray-400 ml-1">(You)</span>
                  )}
                </span>

                {user.id === hostId && (
                  <span title="Host / Room Creator" className="inline-flex">
                    <Crown className="w-3 h-3 text-yellow-500" />
                  </span>
                )}
              </div>

              <div className="text-xs text-gray-400">
                {formatJoinTime(user.joinedAt)}
              </div>
            </div>

            <div className="flex items-center gap-2">
              <div className="w-2 h-2 bg-green-500 rounded-full" title="Online"></div>

              {/* Kick Button (visible only to host, and not shown next to host themself) */}
              {hostId === currentUserId && user.id !== hostId && onKickUser && (
                <button
                  onClick={() => {
                    if (confirm(`Kick ${user.name} from room?`)) onKickUser(user.id);
                  }}
                  className="p-1 hover:bg-gray-700 rounded text-red-400"
                  title="Kick user"
                >
                  <UserMinus className="w-4 h-4" />
                </button>
              )}
            </div>
          </div>
        ))}
      </div>

      {users.length === 0 && (
        <div className="text-center text-gray-500 mt-8">
          <User className="w-8 h-8 mx-auto mb-2 opacity-50" />
          <p className="text-xs">No users in room</p>
        </div>
      )}
    </div>
  );
};

export default UserList;

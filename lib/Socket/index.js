
import { DEFAULT_CONNECTION_CONFIG } from '../Defaults/index.js';
import { makeCommunitiesSocket } from './communities.js';
import { installYowtechCompatibility } from './yowtech-compat.js';
import { enhanceSocket, setupHooks } from '../Utils/index.js';

// export the last socket layer
const makeWASocket = (config) => {
    const newConfig = {
        ...DEFAULT_CONNECTION_CONFIG,
        ...config
    };
    const socket = makeCommunitiesSocket(newConfig);
    if (typeof newConfig.getGroupMetadata !== 'function' && typeof socket.groupMetadata === 'function') {
        newConfig.getGroupMetadata = jid => socket.groupMetadata(jid);
    }
    
    // Apply Yowtech enhancements
    enhanceSocket(socket);
    setupHooks(socket);
    // Yowtech-compatible convenience APIs are part of the Yowtech fork itself.
    // Forward the auth state so sock.yowtech.authHealth()/snapshotAuth()
    // work without re-passing it; an explicit yowtechCompat.authState wins.
    installYowtechCompatibility(socket, {
        authState: newConfig.authState ?? newConfig.auth,
        ...newConfig.yowtechCompat
    });
    
    return socket;
};

export default makeWASocket;
//# sourceMappingURL=index.js.map

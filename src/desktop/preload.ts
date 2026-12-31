// All the app's page can learn about the window around it: the platform, to leave room for the traffic lights.
import { contextBridge } from 'electron';

contextBridge.exposeInMainWorld('octopin', { platform: process.platform });

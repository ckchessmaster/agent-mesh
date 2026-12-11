#!C:\Program Files\nodejs\node.exe

      const { spawn } = require('node:child_process');
      const fs = require('node:fs');
      const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      fs.writeFileSync("C:\\AgentMesh\\workspaces\\sessions\\2cafc8c9-414a-4654-93e1-6d8cc4d9fb9a\\apps\\runner\\.test-tmp-harnesses-1796944491533-2vyzjc\\grandchild.pid", String(grandchild.pid));
      process.stdout.write(JSON.stringify({ type: 'system', session_id: 'hang-1' }) + '\n');
      setInterval(() => {}, 1000);
      

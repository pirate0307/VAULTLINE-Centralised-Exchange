import net from 'node:net';
import tls from 'node:tls';

export function smtpConfigured(): boolean {
  return Boolean(process.env.SMTP_HOST && process.env.SMTP_FROM);
}

function command(socket: net.Socket, line: string | null): Promise<string> {
  return new Promise((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('SMTP server timed out'));
    }, 15000);
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split(/\r?\n/).filter((item) => item.length > 0);
      const last = lines[lines.length - 1];
      if (!last || !/^\d{3} /.test(last)) return;
      cleanup();
      const code = Number(last.slice(0, 3));
      if (code >= 400) reject(new Error(last));
      else resolve(buffer);
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const cleanup = () => {
      clearTimeout(timer);
      socket.off('data', onData);
      socket.off('error', onError);
    };
    socket.on('data', onData);
    socket.on('error', onError);
    if (line !== null) socket.write(`${line}\r\n`);
  });
}

function connectSmtp(): Promise<net.Socket> {
  const host = process.env.SMTP_HOST ?? '';
  const port = Number(process.env.SMTP_PORT || '587');
  const implicitTls = process.env.SMTP_SECURE === 'true' || port === 465;
  return new Promise((resolve, reject) => {
    const socket = implicitTls
      ? tls.connect({ host, port, servername: host })
      : net.connect({ host, port });
    socket.once('error', reject);
    socket.once(implicitTls ? 'secureConnect' : 'connect', () => {
      socket.removeListener('error', reject);
      resolve(socket);
    });
  });
}

export async function sendMail(
  to: string,
  subject: string,
  text: string,
): Promise<boolean> {
  if (!smtpConfigured()) return false;
  const from = process.env.SMTP_FROM ?? '';
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  let socket: net.Socket | null = null;
  try {
    socket = await connectSmtp();
    await command(socket, null);
    await command(socket, 'EHLO vaultline');
    if (process.env.SMTP_SECURE !== 'true' && Number(process.env.SMTP_PORT || '587') !== 465) {
      await command(socket, 'STARTTLS');
      const secure = tls.connect({ socket, servername: process.env.SMTP_HOST });
      await new Promise<void>((resolve, reject) => {
        secure.once('secureConnect', () => resolve());
        secure.once('error', reject);
      });
      socket = secure;
      await command(socket, 'EHLO vaultline');
    }
    if (user && pass) {
      await command(socket, 'AUTH LOGIN');
      await command(socket, Buffer.from(user).toString('base64'));
      await command(socket, Buffer.from(pass).toString('base64'));
    }
    await command(socket, `MAIL FROM:<${from}>`);
    await command(socket, `RCPT TO:<${to}>`);
    await command(socket, 'DATA');
    const body = [
      `From: ${from}`,
      `To: ${to}`,
      `Subject: ${subject}`,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
      '',
      text.replace(/^\./gm, '..'),
      '.',
    ].join('\r\n');
    await command(socket, body);
    await command(socket, 'QUIT');
    return true;
  } catch (error) {
    console.error('Email delivery failed:', error instanceof Error ? error.message : error);
    return false;
  } finally {
    socket?.end();
  }
}

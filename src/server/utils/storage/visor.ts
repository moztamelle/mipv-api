import { execFile } from 'child_process'
import crypto from 'crypto'
import path from 'path'
import type { Formato } from './documentos'

/** Ficheiros do pdf.js que a página do visor carrega. */
export const visorDir = path.dirname(require.resolve('pdfjs-dist/package.json'))

const MAX_LINHAS = 2000
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!)

const ESTILO = `*{box-sizing:border-box}body{margin:0;background:#eef0f7;color:#1a1d33;font:16px/1.6 system-ui,sans-serif;overflow-wrap:anywhere}
.folha{background:#fff;margin:12px auto;max-width:860px;padding:22px 18px;border-radius:12px;box-shadow:0 1px 6px #1f235222}
.folha img{max-width:100%;height:auto}.folha h1,.folha h2,.folha h3{line-height:1.3}.folha a{color:inherit;pointer-events:none;text-decoration:none}
table{border-collapse:collapse}td,th{border:1px solid #d5d8e6;padding:6px 9px;vertical-align:top;min-width:46px}
.grelha{overflow-x:auto;overflow-wrap:normal;font-size:14px;line-height:1.4}.grelha h2{font-size:17px;margin:0 0 10px}
.pagina{margin:12px auto;width:calc(100% - 16px);max-width:1000px;background:#fff;box-shadow:0 1px 6px #1f235222}.pagina canvas,.imagem{display:block;width:100%;height:auto}
.aviso{padding:48px 24px;text-align:center;color:#5d6280}.nota{margin:0 0 14px;color:#5d6280;font-size:13px}`

const pdf = (url: string, nonce: string) => `<div id="p"><p class="aviso">A abrir o documento…</p></div>
<script type="module" nonce="${nonce}">
const raiz=document.getElementById('p');
const erro=()=>{raiz.innerHTML='<p class="aviso">Não foi possível mostrar este PDF.</p>'};
try{
  const base='/api/documentos/visor/';
  const pdfjs=await import(base+'legacy/build/pdf.min.mjs');
  pdfjs.GlobalWorkerOptions.workerSrc=base+'legacy/build/pdf.worker.min.mjs';
  // Tudo de uma vez: a ligação expira e as últimas páginas deixariam de abrir
  const doc=await pdfjs.getDocument({url:${JSON.stringify(url)},disableRange:true,disableStream:true,isEvalSupported:false,cMapUrl:base+'cmaps/',cMapPacked:true,standardFontDataUrl:base+'standard_fonts/'}).promise;
  const primeira=(await doc.getPage(1)).getViewport({scale:1});
  raiz.textContent='';
  // Só ficam desenhadas as páginas perto do ecrã: um PDF grande esgotava a memória do telemóvel
  const obs=new IntersectionObserver((es)=>es.forEach((e)=>{e.target.perto=e.isIntersecting;e.isIntersecting?desenhar(e.target):e.target.replaceChildren()}),{rootMargin:'120% 0px'});
  async function desenhar(div){
    if(div.ocupada||div.firstChild)return;
    div.ocupada=true;
    try{
      const pagina=await doc.getPage(div.numero);const v=pagina.getViewport({scale:1});
      div.style.aspectRatio=v.width+'/'+v.height;
      const largura=Math.min(div.clientWidth*(window.devicePixelRatio||1)*1.5,2200);
      const vista=pagina.getViewport({scale:largura/v.width});
      const c=document.createElement('canvas');c.width=vista.width;c.height=vista.height;
      c.setAttribute('role','img');c.setAttribute('aria-label','Página '+div.numero+' de '+doc.numPages);
      await pagina.render({canvasContext:c.getContext('2d'),viewport:vista}).promise;
      if(div.perto)div.replaceChildren(c);
    }catch{div.innerHTML='<p class="aviso">Não foi possível mostrar esta página.</p>'}
    div.ocupada=false;
  }
  for(let n=1;n<=doc.numPages;n++){const div=document.createElement('div');div.className='pagina';div.numero=n;div.style.aspectRatio=primeira.width+'/'+primeira.height;raiz.append(div);obs.observe(div)}
}catch(e){erro()}
</script>`

/**
 * Lê o Word e o Excel noutro processo: um ficheiro danificado chega a esgotar a memória (deitava a API abaixo, mesmo numa thread)
 * e um muito grande prendia os outros pedidos. É JavaScript simples para correr igual com ts-node e depois de compilado.
 */
const LEITOR = `
const w = JSON.parse(process.argv[1]);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const docx = async () => '<div class="folha"><p class="nota">O aspecto pode ser um pouco diferente do original.</p>' + (await require(w.mammoth).convertToHtml({ path: w.ficheiro })).value + '</div>';
const doc = async () => {
  const texto = (await new (require(w.extractor))().extract(w.ficheiro)).getBody();
  return '<div class="folha"><p class="nota">Neste formato antigo só se mostra o texto.</p>' + texto.split(/\\n+/).map((p) => '<p>' + esc(p) + '</p>').join('') + '</div>';
};
const excel = async () => {
  const X = require(w.xlsx);
  const livro = X.read(require('fs').readFileSync(w.ficheiro), { sheetRows: w.linhas, dateNF: 'dd/mm/yyyy' });
  return livro.SheetNames.filter((_, i) => !livro.Workbook?.Sheets?.[i]?.Hidden).map((nome) => {
    const f = livro.Sheets[nome];
    const cortada = f['!fullref'] && f['!fullref'] !== f['!ref'];
    return '<div class="folha grelha"><h2>' + esc(nome) + '</h2>' + (cortada ? '<p class="nota">Mostram-se só as primeiras ' + w.linhas + ' linhas.</p>' : '')
      + (f['!ref'] ? X.utils.sheet_to_html(f, { header: '', footer: '' }) : '<p class="nota">Folha vazia.</p>') + '</div>';
  }).join('');
};
(w.ficheiro.endsWith('.docx') ? docx() : w.ficheiro.endsWith('.doc') ? doc() : excel()).then((html) => process.stdout.write(html));
`

const lerOffice = (ficheiro: string) =>
  new Promise<string>((resolve, reject) => {
    const dados = {
      ficheiro,
      linhas: MAX_LINHAS,
      mammoth: require.resolve('mammoth'),
      extractor: require.resolve('word-extractor'),
      xlsx: require.resolve('xlsx'),
    }
    execFile(
      process.execPath,
      ['--max-old-space-size=512', '-e', LEITOR, JSON.stringify(dados)],
      // Sem as variáveis da API: o leitor não precisa das palavras-passe
      { timeout: 20_000, killSignal: 'SIGKILL', maxBuffer: 60 * 1024 * 1024, env: {} },
      (error, stdout) => (error || !stdout ? reject(new Error(`O leitor não conseguiu ler (${error?.killed ? 'demorou demasiado' : error?.signal ?? error?.code ?? 'vazio'})`)) : resolve(stdout))
    )
  })

/** Página que mostra o documento dentro da app. Só corre o script do visor: o conteúdo do documento não pode correr nada. */
export const paginaVisor = async (doc: { nome: string; formato: Formato }, ficheiro: string, url: string) => {
  const nonce = crypto.randomBytes(16).toString('base64')
  let corpo: string
  try {
    if (doc.formato === 'PDF') corpo = pdf(url, nonce)
    else if (doc.formato === 'IMAGEM') corpo = `<img class="imagem" src="${esc(url)}" alt="${esc(doc.nome)}">`
    else corpo = await lerOffice(ficheiro)
  } catch (error) {
    console.error('[documentos] Não foi possível mostrar o ficheiro:', error)
    corpo = '<p class="aviso">Não foi possível mostrar este documento. O ficheiro pode estar danificado ou protegido com palavra-passe.</p>'
  }
  const script = doc.formato === 'PDF' ? `script-src 'self' 'nonce-${nonce}'; worker-src 'self' blob:; connect-src 'self'; font-src 'self' data: blob:; ` : ''
  return {
    csp: `default-src 'none'; ${script}img-src 'self' data: blob:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'`,
    html: `<!DOCTYPE html><html lang="pt"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=6"><title>${esc(doc.nome)}</title><style>${ESTILO}</style></head><body>${corpo}</body></html>`,
  }
}

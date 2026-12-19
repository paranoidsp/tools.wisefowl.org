# Regenerates modern.apkg (collection.anki21b, zstd+protobuf) and legacy.apkg
# (schema 11) with the official Anki library:  pip install anki;
# python make_fixtures.py <outdir>   (run from a scratch dir; it writes fx/col/)
import sys, os, base64
from anki.collection import Collection, ExportAnkiPackageOptions
from anki.decks import DeckId
out=sys.argv[1]
os.makedirs('fx/col', exist_ok=True)
for f in os.listdir('fx/col'): os.remove(os.path.join('fx/col',f)) if os.path.isfile(os.path.join('fx/col',f)) else None
col=Collection('fx/col/c.anki2')
did=col.decks.id('Fixture Deck::Sub')
png=base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==')
name=col.media.write_data('dot.png', png)
basic=col.models.by_name('Basic')
n=col.new_note(basic); n['Front']='What is \\(2+2\\)?'; n['Back']=f'Four <img src="{name}">'; n.tags=['arith']; col.add_note(n, did)
cl=col.models.by_name('Cloze')
n=col.new_note(cl); n['Text']='The mean of a die is {{c1::3.5}} and its variance is {{c2::\\(35/12\\)}}.'; col.add_note(n, did)
rev=col.models.by_name('Basic (and reversed card)')
n=col.new_note(rev); n['Front']='chien'; n['Back']='dog'; col.add_note(n, did)
for legacy, fn in [(False,'modern.apkg'),(True,'legacy.apkg')]:
    opts=ExportAnkiPackageOptions(with_scheduling=False, with_deck_configs=False, with_media=True, legacy=legacy)
    from anki.import_export_pb2 import ExportLimit
    col.export_anki_package(out_path=os.path.join(out,fn), options=opts, limit=None)
col.close()
print('ok')

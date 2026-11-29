import re,sys
d=sys.argv[1]
idx=open(d+'/public/index.html',encoding='utf-8').read()
src=open(d+'/admin.src.html',encoding='utf-8').read().replace('<b>Stream</b›','<b>Stream</b>')
cfg=re.search(r'const firebaseConfig=\{.*?\};',idx).group(0)
def grab(name):
    m=re.search(r'(?:const|let) '+name+r'=(.*?);\n',idx,re.S)
    return m.group(1)
sample='const SAMPLE={C:%s,TEA:%s,PL:%s,LES:%s,DUR:%s};'%(grab('C'),grab('TEA'),grab('PL'),grab('LES'),grab('DUR'))
src=src.replace('/*CONFIG*/',cfg).replace('/*SAMPLE*/',sample)
open(d+'/public/admin.html','w',encoding='utf-8').write(src)
print(len(src))
